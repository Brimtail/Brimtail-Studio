// Gathers what the Windows installer ships besides the app itself, into
// apps/desktop/src-tauri/bundle-extra/ (see src-tauri/installer/installer.nsi):
//   app/     - the licenses, this source code (brimtail-source), and the program that runs the search AI
//              (onnxruntime, Windows x64 only)
//   node/    - a Node.js with npm just for Brimtail (a copy of the one this build runs on)
//   models/  - the search AI (from your Brimtail data folder; see README.md)
// Nothing is downloaded: everything is copied from this PC.
import fs from "node:fs";
import path from "node:path";
import { sourceFiles } from "./source-files.mjs";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, "apps", "desktop", "src-tauri", "bundle-extra");
fs.rmSync(out, { recursive: true, force: true });
const copy = (from, to) => {
  if (!fs.existsSync(from)) throw new Error(`Missing: ${from}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
};
const stop = (why) => {
  console.error(`\n${why}\n`);
  process.exit(1);
};
const app = path.join(out, "app");
const nm = path.join(root, "node_modules");
const parts = path.join(app, "core", "node_modules");

// Windows' line endings, so that Notepad and the installer show them well.
for (const f of ["LICENSE", "THIRD-PARTY-LICENSES.txt"]) {
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, f.replace(/(\.txt)?$/, ".txt")), fs.readFileSync(path.join(root, f), "utf8").replace(/\r?\n/g, "\r\n"));
}

// ---- This source code, so anyone can read what the installer is made from. ----
for (const f of sourceFiles(root)) copy(path.join(root, f), path.join(app, "brimtail-source", f));

// ---- What runs the search AI. Its two graphics card files (35 MB) are left out: it runs on the processor. ----
const ort = path.join(parts, "onnxruntime-node");
const bin = path.join("bin", "napi-v6", "win32", "x64");
for (const f of ["package.json", "dist", path.join(bin, "onnxruntime.dll"), path.join(bin, "onnxruntime_binding.node")]) copy(path.join(nm, "onnxruntime-node", f), path.join(ort, f));
for (const f of ["package.json", path.join("dist", "cjs")]) copy(path.join(nm, "onnxruntime-common", f), path.join(parts, "onnxruntime-common", f));
for (const e of fs.readdirSync(parts, { recursive: true })) if (/\.(map|d\.ts)$/.test(String(e))) fs.rmSync(path.join(parts, String(e)));
// It needs these Microsoft files, and a new PC may not have them. They come with the Visual Studio build tools.
const redist = [];
for (const pf of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]) for (const year of ls(path.join(pf ?? "", "Microsoft Visual Studio"))) for (const kind of ls(year)) for (const v of ls(path.join(kind, "VC", "Redist", "MSVC"))) for (const d of ls(path.join(v, "x64"))) if (/\\Microsoft\.VC\d+\.CRT$/.test(d)) redist.push(d);
if (!redist.length) stop("The Visual C++ files weren't found. Install the Visual Studio Build Tools with \"Desktop development with C++\" (Rust needs them too).");
redist.sort((a, b) => version(a).localeCompare(version(b), "en", { numeric: true }));
for (const f of ["msvcp140.dll", "msvcp140_1.dll", "msvcp140_atomic_wait.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) copy(path.join(redist.at(-1), f), path.join(ort, bin, f));
function ls(d) {
  return fs.existsSync(d) && fs.statSync(d).isDirectory() ? fs.readdirSync(d).map((e) => path.join(d, e)) : [];
}
function version(d) {
  return path.basename(path.dirname(path.dirname(d)));
}

// ---- Node.js with npm ----
const nodeDir = path.dirname(process.execPath);
copy(process.execPath, path.join(out, "node", "node.exe"));
if (!fs.existsSync(path.join(nodeDir, "node_modules", "npm"))) stop(`npm wasn't found next to ${process.execPath}. Build with a Node.js from nodejs.org.`);
copy(path.join(nodeDir, "node_modules", "npm"), path.join(out, "node", "node_modules", "npm"));
for (const f of ["npm.cmd", "npx.cmd"]) copy(path.join(nodeDir, f), path.join(out, "node", f));
copy(path.join(root, "scripts", "licenses", "nodejs.txt"), path.join(out, "node", "LICENSE.txt"));
// What it installs goes in your user folder, as with the Node.js installer.
fs.writeFileSync(path.join(out, "node", "node_modules", "npm", "npmrc"), "prefix=${APPDATA}\\npm\n");

// ---- The search AI ----
const name = "bge-small-en-v1.5";
const model = path.join(process.env.BRIMTAIL_DATA_DIR ?? path.join(process.env.LOCALAPPDATA ?? "", "BrimtailStudio"), "models", name);
if (!fs.existsSync(path.join(model, "model_quantized.onnx"))) stop(`The search AI wasn't found in ${model}.\nOpen Brimtail Studio, press "Add the search AI" in Settings, and build again.`);
for (const f of ["model_quantized.onnx", "tokenizer.json", "tokenizer_config.json"]) copy(path.join(model, f), path.join(out, "models", name, f));
copy(path.join(root, "scripts", "licenses", "search-ai.txt"), path.join(out, "models", name, "LICENSE.txt"));

// ---- Sizes for the installer's pages ----
const kb = (...dirs) => {
  let bytes = 0;
  for (const d of dirs) for (const e of fs.readdirSync(d, { recursive: true, withFileTypes: true })) if (e.isFile()) bytes += fs.statSync(path.join(e.parentPath, e.name)).size;
  return Math.ceil(bytes / 1024);
};
const mb = (n) => Math.round(n / 1024);
const nodeKb = kb(path.join(out, "node"));
const searchKb = kb(path.join(out, "models"));
const APP = 16 * 1024; // the app itself, about
fs.writeFileSync(path.join(out, "sizes.nsh"), `!define NODE_VERSION "${process.versions.node}"\n!define NODE_MB ${mb(nodeKb)}\n!define SEARCH_ID "${name}/ea104dac"\n!define SEARCH_MB ${mb(searchKb)}\n!define APP_KB ${kb(app) + APP}\n`);
console.log(`Staged for the installer: ${mb(kb(out))} MB in ${path.relative(root, out)}`);
