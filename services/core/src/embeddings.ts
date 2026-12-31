// Semantic memory search: each memory gets a "meaning fingerprint" (an embedding) from a small local
// model (bge-small-en-v1.5, run with ONNX Runtime). A search then finds memories that mean the same
// thing even when they use different words. Everything runs on this PC: the model files live in
// <data folder>\models, the fingerprints in the Brimtail database, and nothing is sent anywhere.
//
// The model is loaded only when it's needed and unloaded after 10 idle minutes. Without the model
// files, search works exactly as before (by words only).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { now } from "./db.js";
import type { Studio } from "./studio.js";

export const MODEL = "bge-small-en-v1.5";
const DIM = 384;
const FILES = ["model_quantized.onnx", "tokenizer.json", "tokenizer_config.json"];
// BGE models find passages better when a short query carries this instruction.
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
const IDLE_UNLOAD_MS = 10 * 60_000;
/** How close a memory must be in meaning to count as a hit on its own (cosine, 0-1). */
export const MIN_SCORE = 0.6;

/** Where the model files are: a folder set for tests, your data folder, or the copy shipped with the installer. */
export const modelDir = (s: Studio) => {
  if (process.env.BRIMTAIL_MODELS_DIR) return path.join(process.env.BRIMTAIL_MODELS_DIR, MODEL);
  const own = path.join(s.dataDir, "models", MODEL);
  if (fs.existsSync(path.join(own, "model_quantized.onnx")) || !process.env.BRIMTAIL_BUNDLED_MODELS) return own;
  return path.join(process.env.BRIMTAIL_BUNDLED_MODELS, MODEL);
};

/** Are the model files there? (Cheap: no loading.) */
export function semanticAvailable(s: Studio): boolean {
  if (process.env.BRIMTAIL_SEMANTIC === "off") return false;
  const dir = modelDir(s);
  return FILES.every((f) => fs.existsSync(path.join(dir, f)));
}

interface Loaded {
  session: any;
  ort: any;
  tok: any;
}
let loaded: Loaded | null = null;
let loading: Promise<Loaded> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let failed: string | null = null;

function touch() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => void unload(), IDLE_UNLOAD_MS);
  idleTimer.unref?.();
}

export async function unload() {
  const l = loaded;
  loaded = null;
  loading = null;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  try {
    await l?.session.release?.();
  } catch {}
}

async function load(s: Studio): Promise<Loaded> {
  if (loaded) return loaded;
  if (!loading)
    loading = (async () => {
      const dir = modelDir(s);
      const ortMod: any = await import("onnxruntime-node");
      const ort = ortMod.default ?? ortMod;
      const { Tokenizer } = await import("@huggingface/tokenizers");
      const tok = new Tokenizer(JSON.parse(fs.readFileSync(path.join(dir, "tokenizer.json"), "utf8")), JSON.parse(fs.readFileSync(path.join(dir, "tokenizer_config.json"), "utf8")));
      const session = await ort.InferenceSession.create(path.join(dir, "model_quantized.onnx"), { intraOpNumThreads: 1 });
      loaded = { session, ort, tok };
      failed = null;
      return loaded;
    })().catch((e) => {
      loading = null;
      failed = String(e?.message ?? e);
      throw e;
    });
  return loading;
}

/** The meaning fingerprint of a text (unit length, so a dot product is the cosine). */
export async function embed(s: Studio, text: string, isQuery = false): Promise<Float32Array> {
  const { session, ort, tok } = await load(s);
  touch();
  const enc = tok.encode((isQuery ? QUERY_PREFIX : "") + text);
  const ids: number[] = enc.ids.slice(0, 512);
  const n = ids.length;
  const t = (a: number[]) => new ort.Tensor("int64", BigInt64Array.from(a.map((x) => BigInt(x))), [1, n]);
  const out = await session.run({ input_ids: t(ids), attention_mask: t(ids.map(() => 1)), token_type_ids: t(ids.map(() => 0)) });
  const v = Float32Array.from((out.last_hidden_state.data as Float32Array).subarray(0, DIM)); // the [CLS] token
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

const hashOf = (title: string, content: string) => crypto.createHash("sha1").update(`${title}\n${content}`).digest("hex");

// One background job at a time, so fingerprinting never competes with itself.
let chain: Promise<unknown> = Promise.resolve();
const queue = <T>(fn: () => Promise<T>) => (chain = chain.then(fn, fn)) as Promise<T>;

/** Brings one project's fingerprints up to date (new or changed memories only). Returns how many it made. */
export function syncProject(s: Studio, projectId: string): Promise<number> {
  return queue(async () => {
    if (!semanticAvailable(s)) return 0;
    const rows = s.db.all<{ id: string; title: string; content: string; hash: string | null }>(
      `SELECT m.id, m.title, m.content, e.hash FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
        WHERE m.project_id = ? AND m.locked = 0`,
      MODEL,
      projectId,
    );
    let made = 0;
    for (const r of rows) {
      const h = hashOf(r.title, r.content);
      if (r.hash === h) continue;
      const v = await embed(s, `${r.title}\n${r.content}`);
      // The memory may have been deleted meanwhile: only store it if it's still there.
      s.db.run(
        `INSERT INTO memory_embeddings (memory_id, project_id, model, hash, vec, updated_at)
           SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?)
         ON CONFLICT(memory_id) DO UPDATE SET model = excluded.model, hash = excluded.hash, vec = excluded.vec, updated_at = excluded.updated_at`,
        r.id,
        projectId,
        MODEL,
        h,
        new Uint8Array(v.buffer),
        now(),
        r.id,
      );
      made++;
    }
    return made;
  });
}

/**
 * Memories in this project closest in meaning to the query, best first, with their score.
 * Strictly this project's memories: the query never looks at another project.
 */
export async function semanticSearch(s: Studio, projectId: string, query: string, limit = 50): Promise<{ id: string; score: number }[]> {
  await syncProject(s, projectId); // anything saved a moment ago is included
  const q = await embed(s, query, true);
  const rows = s.db.all<{ memory_id: string; vec: Uint8Array }>("SELECT memory_id, vec FROM memory_embeddings WHERE project_id = ? AND model = ?", projectId, MODEL);
  const scored = rows.map((r) => {
    const v = new Float32Array(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength / 4);
    let dot = 0;
    for (let i = 0; i < DIM; i++) dot += q[i] * v[i];
    return { id: r.memory_id, score: dot };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** What the Memory Vault shows: is semantic search on, and how much is fingerprinted. */
export function semanticStatus(s: Studio, projectId?: string) {
  const available = semanticAvailable(s);
  const total = projectId ? (s.db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE project_id = ?", projectId)?.n ?? 0) : null;
  const indexed = projectId ? (s.db.get<{ n: number }>("SELECT COUNT(*) n FROM memory_embeddings WHERE project_id = ? AND model = ?", projectId, MODEL)?.n ?? 0) : null;
  return { available, model: MODEL, loaded: !!loaded, error: failed, total, indexed };
}

/** Keeps fingerprints current: after memories change, and once at startup for everything. */
export function startEmbeddings(s: Studio) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const onEvent = (ev: { topic: string; project_id: string | null }) => {
    if (ev.topic !== "memories" || !ev.project_id) return;
    const pid = ev.project_id;
    const t = timers.get(pid);
    if (t) clearTimeout(t);
    timers.set(
      pid,
      setTimeout(() => {
        timers.delete(pid);
        void syncProject(s, pid).catch(() => {});
      }, 1500),
    );
  };
  s.events.on("event", onEvent);
  const first = setTimeout(() => {
    for (const p of s.db.all<{ id: string }>("SELECT id FROM projects")) void syncProject(s, p.id).catch(() => {});
  }, 5000);
  first.unref?.();
  return () => {
    s.events.off("event", onEvent);
    clearTimeout(first);
    for (const t of timers.values()) clearTimeout(t);
  };
}
