// Makes the list of other people's software in Brimtail Studio:
//   THIRD-PARTY-LICENSES.txt              - the full license texts (also put in the install folder)
//   apps/desktop/src/assets/credits.json  - the short list for Settings, Credits and licenses
// It reads what is really used: the npm packages and Rust parts built into the app. The texts of the
// bigger parts are in scripts/licenses. Run it after adding or updating a package: npm run licenses
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = (f) => fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
const own = (f) => read(path.join(root, "scripts", "licenses", f));
const ISLICENSE = /^(licen[cs]e|copying|notice|unlicense)([-_. ].*)?$/i;
const textsIn = (dir) => fs.readdirSync(dir).filter((f) => ISLICENSE.test(f) && fs.statSync(path.join(dir, f)).isFile()).sort().map((f) => read(path.join(dir, f)));
const page = (u) => (typeof u === "string" ? u : u?.url ?? "").replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/^ssh:\/\/git@/, "https://").replace(/^git@github\.com:/, "https://github.com/").replace(/\.git$/, "").replace(/^github:/, "https://github.com/").replace(/^(?=[\w.-]+\/[\w.-]+$)/, "https://github.com/");

const lock = JSON.parse(read(path.join(root, "package-lock.json"))).packages;
const version = (name) => lock[`node_modules/${name}`].version;
const main = [
  { name: "Node.js", version: process.versions.node, by: "OpenJS Foundation and Node.js contributors", license: "MIT and others", url: "https://nodejs.org", what: "The engine Brimtail runs on. Only added by the installer when the PC has no Node.js 24 or newer.", texts: [own("nodejs.txt")] },
  { name: "bge-small-en-v1.5", version: null, by: "BAAI (this version by Xenova)", license: "MIT", url: "https://huggingface.co/Xenova/bge-small-en-v1.5", what: "The search AI: finds memories by meaning.", texts: [own("search-ai.txt")] },
  { name: "ONNX Runtime", version: version("onnxruntime-node"), by: "Microsoft", license: "MIT", url: "https://github.com/microsoft/onnxruntime", what: "Runs the search AI on this PC.", texts: [own("onnxruntime.txt"), own("onnxruntime-parts.txt")] },
  { name: "Visual C++ Runtime", version: null, by: "Microsoft", license: "Microsoft Visual Studio redistributable", url: "https://visualstudio.microsoft.com/license-terms/", what: "Windows files the search AI needs.", texts: ["Copyright (c) Microsoft Corporation. All rights reserved.\nThese files (vcruntime140.dll, msvcp140.dll and related) are included unchanged as\nVisual Studio redistributable files, under the Microsoft Visual Studio license terms:\nhttps://visualstudio.microsoft.com/license-terms/"] },
  { name: "NSIS", version: null, by: "Nullsoft and contributors", license: "zlib/libpng and others", url: "https://nsis.sourceforge.io", what: "Makes the installer.", texts: [own("nsis.txt")] },
];

// ---- npm: everything the app needs while it runs, starting from the four parts of this repository ----
const npm = new Map();
const find = (from, name) => {
  for (let at = from; ; at = at.slice(0, Math.max(0, at.lastIndexOf("/node_modules/")))) {
    const key = `${at ? `${at}/` : ""}node_modules/${name}`;
    if (lock[key]) return lock[key].link ? lock[key].resolved : key;
    if (!at) return null;
  }
};
// Only its install script needs these, and that never runs on your PC.
const NOT_SHIPPED = { "node_modules/onnxruntime-node": ["adm-zip", "global-agent"] };
const walk = (key) => {
  if (npm.has(key)) return;
  npm.set(key, lock[key]);
  for (const name of Object.keys(lock[key].dependencies ?? {})) {
    if (NOT_SHIPPED[key]?.includes(name)) continue;
    const next = find(key, name);
    if (next) walk(next);
  }
};
for (const part of ["services/core", "services/mcp-server", "apps/desktop"]) walk(part);
walk("node_modules/tailwindcss"); // its base styles are in the app's style sheet
const items = [];
for (const key of npm.keys()) {
  if (!key.startsWith("node_modules/") && !key.includes("/node_modules/")) continue; // our own
  const dir = path.join(root, key);
  const p = JSON.parse(read(path.join(dir, "package.json")));
  if (p.name.startsWith("@types/") || p.name.startsWith("onnxruntime-")) continue;
  const by = typeof p.author === "string" ? p.author.replace(/\s*[<(].*$/, "") : p.author?.name;
  items.push({ name: p.name, version: p.version, by: by ?? "", license: typeof p.license === "string" ? p.license : p.license?.type ?? "see text", url: page(p.repository) || p.homepage || "", texts: textsIn(dir) });
}

// ---- Rust: what is linked into brimtail-studio.exe ----
const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--offline", "--filter-platform", "x86_64-pc-windows-msvc", "--manifest-path", path.join(root, "apps", "desktop", "src-tauri", "Cargo.toml")], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
const crates = new Map(meta.packages.map((p) => [p.id, p]));
const linked = new Set();
const visit = (id) => {
  if (linked.has(id) || crates.get(id).targets.some((t) => t.kind.includes("proc-macro"))) return;
  linked.add(id);
  for (const d of nodes.get(id).deps) if (d.dep_kinds.some((k) => k.kind === null)) visit(d.pkg);
};
visit(meta.resolve.root);
for (const id of linked) {
  const p = crates.get(id);
  if (id === meta.resolve.root) continue;
  items.push({ name: p.name, version: p.version, by: p.authors.map((a) => a.replace(/\s*<.*$/, "")).join(", "), license: p.license ?? "see text", url: p.repository ?? p.homepage ?? "", texts: textsIn(path.dirname(p.manifest_path)) });
}
items.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

// ---- the file: every text once, with the packages it belongs to ----
const line = "=".repeat(80);
const title = (x) => `${x.name}${x.version ? ` ${x.version}` : ""}`;
const groups = new Map();
for (const x of items) {
  const note = x.texts.length ? x.texts.join("\n\n") : `License: ${x.license}\nIts package has no license text of its own; see its page.`;
  groups.set(note, [...(groups.get(note) ?? []), x]);
}
const out = [
  "OTHER PEOPLE'S SOFTWARE IN BRIMTAIL STUDIO",
  "Made by scripts/licenses.mjs. Brimtail Studio itself is under its own LICENSE.",
  ...main.map((x) => `${line}\n${title(x)}\nBy ${x.by} - ${x.license}\n${x.url}\n${line}\n\n${x.texts.join("\n\n")}`),
  ...[...groups].map(([text, list]) => `${line}\n${list.map((x) => `${title(x)} - ${x.license}${x.by ? ` - ${x.by}` : ""}${x.url ? `\n    ${x.url}` : ""}`).join("\n")}\n${line}\n\n${text}`),
].join("\n\n");
fs.writeFileSync(path.join(root, "THIRD-PARTY-LICENSES.txt"), out + "\n");
const short = ({ texts, ...x }) => x;
fs.writeFileSync(path.join(root, "apps", "desktop", "src", "assets", "credits.json"), JSON.stringify({ main: main.map(short), others: items.map(short) }, null, 1) + "\n");
const none = items.filter((x) => !x.texts.length);
console.log(`Licenses: ${main.length} main parts, ${items.length} packages, ${(out.length / 1024).toFixed(0)} KB.${none.length ? ` No text of their own (${none.length}): ${none.map((x) => `${x.name} (${x.license})`).join(", ")}` : ""}`);
