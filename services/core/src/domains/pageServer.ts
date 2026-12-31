// One-click page preview: shows a plain HTML file from the project without a dev server or a command.
// A tiny read-only web server on this PC only (127.0.0.1, a random free port) hands out the project's
// own files. Hidden files (.env, .git …) and anything outside the project folder are never served.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { invalid, notFound } from "../errors.js";
import type { Studio } from "../studio.js";
import { getProject } from "./projects.js";
import { safeResolve } from "./workspace.js";
import { walkProject } from "./snapshots.js";

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json; charset=utf-8", map: "application/json",
  txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8", xml: "application/xml", csv: "text/csv; charset=utf-8",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon", bmp: "image/bmp",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", webm: "video/webm",
  wasm: "application/wasm", glb: "model/gltf-binary", gltf: "model/gltf+json", pdf: "application/pdf",
};
export const isPage = (f: string) => /\.html?$/i.test(f);

interface Page {
  server: http.Server;
  port: number;
  path: string;
}
const pages = new Map<string, Page>();

const clean = (rel: string) => rel.replace(/\\/g, "/").replace(/^\.?\//, "");
const hidden = (rel: string) => rel.split("/").some((p) => p.startsWith("."));

function rootOf(s: Studio, projectId: string) {
  const root = getProject(s, projectId).root_path;
  if (!root) throw invalid("This project has no folder. Link one in Projects first.");
  return root;
}

function serve(s: Studio, projectId: string, port: () => number): http.RequestListener {
  return (req, res) => {
    const end = (code: number, text: string) => {
      res.writeHead(code, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(text);
    };
    try {
      // Only this exact address: a website can't reach it by pointing its own name at this PC.
      if (req.headers.host !== `127.0.0.1:${port()}`) return end(403, "Not allowed");
      if (req.method !== "GET" && req.method !== "HEAD") return end(405, "Read only");
      let rel = clean(decodeURIComponent((req.url ?? "/").split(/[?#]/)[0]));
      const root = rootOf(s, projectId);
      if (hidden(rel) || rel.includes("\0")) return end(404, "Not found");
      let file = safeResolve(root, rel);
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
        rel = `${rel.replace(/\/$/, "")}/index.html`.replace(/^\//, "");
        file = safeResolve(root, rel);
      }
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return end(404, `${rel} isn't in the project folder`);
      const size = fs.statSync(file).size;
      const head: Record<string, string | number> = {
        "content-type": MIME[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream",
        "cache-control": "no-store", // always the newest version of the file
        "x-content-type-options": "nosniff",
        "accept-ranges": "bytes",
      };
      // Sound and video ask for parts of a file.
      const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      const from = r ? Number(r[1]) : 0;
      const to = r && r[2] ? Math.min(Number(r[2]), size - 1) : size - 1;
      if (r && (from >= size || from > to)) {
        res.writeHead(416, { "content-range": `bytes */${size}` });
        return void res.end();
      }
      res.writeHead(r ? 206 : 200, { ...head, "content-length": size ? to - from + 1 : 0, ...(r ? { "content-range": `bytes ${from}-${to}/${size}` } : {}) });
      if (req.method === "HEAD" || !size) return void res.end();
      fs.createReadStream(file, { start: from, end: to }).on("error", () => res.destroy()).pipe(res);
    } catch {
      if (!res.headersSent) end(404, "Not found");
      else res.destroy();
    }
  };
}

async function startServer(s: Studio, projectId: string) {
  let port = 0;
  const server = http.createServer(serve(s, projectId, () => port));
  await new Promise<void>((ok, no) => server.once("error", no).listen(0, "127.0.0.1", ok));
  port = (server.address() as { port: number }).port;
  server.unref();
  return { server, port };
}

const toUrl = (port: number, rel: string) => `http://127.0.0.1:${port}/${rel.split("/").map(encodeURIComponent).join("/")}`;

/** The same files for the agents' test browser, on its own server, so it doesn't change what you're looking at. */
const testServers = new Map<string, Promise<{ server: http.Server; port: number }>>();
export async function testPageUrl(s: Studio, projectId: string, rel: string): Promise<string> {
  const [, file0, tail] = /^([^?#]*)(.*)$/.exec(rel)!;
  const file = clean(file0);
  if (!isPage(file)) throw invalid("Only HTML files can be opened as a page (or pass your local server's address)");
  const abs = safeResolve(rootOf(s, projectId), file);
  if (hidden(file) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw notFound("That page");
  let t = testServers.get(projectId);
  if (!t) {
    testServers.set(projectId, (t = startServer(s, projectId)));
    t.then((x) => testPorts.set(x.port, projectId)).catch(() => testServers.delete(projectId));
  }
  return toUrl((await t).port, file) + tail;
}
const testPorts = new Map<number, string>();

/** Which project a page address on this PC belongs to. */
export function pagePort(port: number): string | null {
  return testPorts.get(port) ?? [...pages].find(([, p]) => p.port === port)?.[0] ?? null;
}

/** Shows one of the project's HTML files in Web Preview. */
export async function openPage(s: Studio, projectId: string, rel: string) {
  const file = clean(rel);
  if (!isPage(file)) throw invalid("Only HTML files can be previewed as a page");
  const abs = safeResolve(rootOf(s, projectId), file);
  if (hidden(file) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw notFound("That page");
  const cur = pages.get(projectId);
  if (cur) cur.path = file;
  else {
    const { server, port } = await startServer(s, projectId);
    const other = pages.get(projectId); // opened twice at the same moment
    if (other) {
      server.close();
      other.path = file;
    } else pages.set(projectId, { server, port, path: file });
  }
  s.emit({ topic: "preview", project_id: projectId });
  return pageStatus(projectId);
}

export function closePage(s: Studio, projectId: string) {
  const p = pages.get(projectId);
  if (!p) return;
  pages.delete(projectId);
  p.server.close();
  p.server.closeAllConnections();
  s.emit({ topic: "preview", project_id: projectId });
}

export function closeAllPages() {
  for (const p of pages.values()) {
    p.server.close();
    p.server.closeAllConnections();
  }
  pages.clear();
  for (const t of testServers.values())
    void t.then(({ server }) => {
      server.close();
      server.closeAllConnections();
    }).catch(() => {});
  testServers.clear();
  testPorts.clear();
}

export function pageStatus(projectId: string) {
  const p = pages.get(projectId);
  return p ? { path: p.path, url: toUrl(p.port, p.path) } : null;
}

/** A project that needs its own dev server (npm run dev …): its HTML doesn't work on its own. */
function devCommand(root: string): string | null {
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
    return scripts.dev ? "npm run dev" : scripts.start ? "npm start" : null;
  } catch {
    return null;
  }
}

/** The project's pages to offer: index.html first, then the ones nearest the top folder. */
export function findPages(s: Studio, projectId: string, limit = 12): string[] {
  const root = getProject(s, projectId).root_path;
  if (!root || !fs.existsSync(root)) return [];
  const out: string[] = [];
  walkProject(root, (rel) => void (isPage(rel) && !hidden(clean(rel)) && out.push(clean(rel))), 5000);
  const rank = (f: string) => f.split("/").length * 2 - (/(^|\/)index\.html?$/i.test(f) ? 1 : 0);
  return out.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, limit);
}

/** What "Open it" on a finished task shows: the page it changed, the project's page, or its dev server. */
export function previewTarget(s: Studio, projectId: string, files: string[] = []): { kind: "page"; path: string } | { kind: "server"; command: string } | null {
  const root = getProject(s, projectId).root_path;
  if (!root || !fs.existsSync(root)) return null;
  const command = devCommand(root);
  if (command) return { kind: "server", command };
  const inside = (f: string) => {
    try {
      return isPage(f) && !path.isAbsolute(f) && !hidden(clean(f)) && fs.existsSync(safeResolve(root, clean(f)));
    } catch {
      return false;
    }
  };
  const page = files.find(inside) ?? (files.some((f) => /\.(html?|css|m?js|svg|png|jpe?g|webp|gif)$/i.test(f)) ? findPages(s, projectId, 1)[0] : undefined);
  return page ? { kind: "page", path: clean(page) } : null;
}
