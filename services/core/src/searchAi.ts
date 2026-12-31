// Adds the search AI for someone who skipped it in the installer: only when you press the button.
// The files come from its public page on Hugging Face, always the same version, and each one is
// compared with a fingerprint before it's used. Nothing about you or your projects is sent.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SearchAi } from "@brimtail/shared-types";
import { MODEL, semanticAvailable, semanticStatus, syncProject } from "./embeddings.js";
import { invalid } from "./errors.js";
import { USER, type Actx, type Studio } from "./studio.js";

const VERSION = "ea104dacec62c0de699686887e3f920caeb4f3e3";
export const SEARCH_AI_PAGE = "https://huggingface.co/Xenova/bge-small-en-v1.5";
export interface ModelFile { from: string; name: string; size: number; sha256: string }
export const MODEL_FILES: ModelFile[] = [
  { from: "onnx/model_quantized.onnx", name: "model_quantized.onnx", size: 34014426, sha256: "6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4" },
  { from: "tokenizer.json", name: "tokenizer.json", size: 711396, sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66" },
  { from: "tokenizer_config.json", name: "tokenizer_config.json", size: 366, sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3" },
];

let job: { done: number; total: number } | null = null;
let error: string | null = null;

export const searchAi = (s: Studio): SearchAi => ({
  available: semanticAvailable(s),
  model: MODEL,
  page: SEARCH_AI_PAGE,
  size: MODEL_FILES.reduce((n, f) => n + f.size, 0),
  progress: job && Math.floor((job.done / job.total) * 100),
  error: error ?? semanticStatus(s).error,
});

type Get = (file: ModelFile) => Promise<Response>;
const fromHuggingFace: Get = (f) => fetch(`${SEARCH_AI_PAGE}/resolve/${VERSION}/${f.from}`, { signal: AbortSignal.timeout(15 * 60_000) });

export async function installSearchAi(s: Studio, a: Actx = USER, get: Get = fromHuggingFace, files = MODEL_FILES): Promise<SearchAi> {
  if (a.actor !== "user") throw invalid("Only the user can add the search AI");
  if (job) throw invalid("The search AI is already being added");
  if (semanticAvailable(s)) return searchAi(s);
  const tell = () => s.emit({ topic: "memories", project_id: null });
  const home = path.join(s.dataDir, "models", MODEL);
  const part = `${home}.part`;
  job = { done: 0, total: files.reduce((n, f) => n + f.size, 0) };
  error = null;
  tell();
  try {
    fs.rmSync(part, { recursive: true, force: true });
    fs.mkdirSync(part, { recursive: true });
    for (const f of files) {
      const r = await get(f).catch(() => null);
      if (!r?.ok || !r.body) throw new Error("Hugging Face couldn't be reached. Check your internet and try again.");
      const hash = crypto.createHash("sha256");
      const out = fs.openSync(path.join(part, f.name), "w");
      let size = 0;
      let told = Date.now();
      try {
        for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
          size += chunk.length;
          if (size > f.size) break; // not the file we know
          hash.update(chunk);
          fs.writeSync(out, chunk);
          job.done += chunk.length;
          if (Date.now() - told > 400) (told = Date.now()), tell();
        }
      } finally {
        fs.closeSync(out);
      }
      if (size !== f.size || hash.digest("hex") !== f.sha256) throw new Error("The download isn't the file Brimtail expects, so it wasn't used. Try again.");
    }
    // Only complete, checked files ever get the real name.
    fs.rmSync(home, { recursive: true, force: true });
    fs.renameSync(part, home);
    s.log(a, null, "search_ai.install", { type: "package", id: MODEL });
    for (const p of s.db.all<{ id: string }>("SELECT id FROM projects")) void syncProject(s, p.id).catch(() => {});
  } catch (e: any) {
    fs.rmSync(part, { recursive: true, force: true });
    error = String(e?.message ?? e);
  } finally {
    job = null;
    tell();
  }
  return searchAi(s);
}
