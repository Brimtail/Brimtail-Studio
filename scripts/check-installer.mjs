// Is a Brimtail Studio installer (or an installed copy) really made from this code? Compares every file in
// it with the ones you built yourself, see README.md. Nothing in it is run, and nothing on your PC is changed.
//   npm run check:installer -- "C:\folder\Brimtail.Studio_1.0.0_x64-setup.exe"   (needs 7-Zip to unpack it)
//   npm run check:installer -- "C:\folder\where\Brimtail Studio\is\installed"
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sourceFiles } from "./source-files.mjs";

const root = path.resolve(import.meta.dirname, "..");
const tauri = path.join(root, "apps", "desktop", "src-tauri");
const extra = path.join(tauri, "bundle-extra");
const stop = (why) => {
  console.error(`\n${why}\n`);
  process.exit(2);
};
const given = process.argv[2] && path.resolve(process.env.INIT_CWD ?? ".", process.argv[2]);
if (!given || !fs.existsSync(given)) stop('Give the installer or the installed folder:\n  npm run check:installer -- "C:\\folder\\setup.exe"');
const exe = path.join(process.env.CARGO_TARGET_DIR ?? path.join(tauri, "target"), "release", "brimtail-studio.exe");
if (!fs.existsSync(exe) || !fs.existsSync(path.join(extra, "sizes.nsh"))) stop("Build your own first, so there is something to compare with: npm run build:installer");

let dir = given;
let temp = "";
if (fs.statSync(given).isFile()) {
  const zip = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].map((p) => path.join(p ?? "", "7-Zip", "7z.exe")).find((p) => fs.existsSync(p));
  if (!zip) stop("7-Zip (7-zip.org) is needed to unpack the installer without running it. Or give the folder Brimtail Studio is installed in.");
  console.log(`Fingerprint (SHA256): ${createHash("sha256").update(fs.readFileSync(given)).digest("hex").toUpperCase()}`);
  dir = temp = fs.mkdtempSync(path.join(os.tmpdir(), "brimtail-check-"));
  const r = spawnSync(zip, ["x", "-y", `-o${dir}`, given], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) {
    fs.rmSync(temp, { recursive: true, force: true });
    stop(`7-Zip couldn't unpack it.\n${r.stderr}`);
  }
}

// Where each file should come from.
const tools = path.join(process.env.LOCALAPPDATA ?? "", "tauri"); // where the build tool keeps the installer maker (NSIS)
const nsis = fs.existsSync(tools) ? fs.readdirSync(tools).filter((d) => fs.existsSync(path.join(tools, d, "Plugins", "x86-unicode"))) : [];
const plugins = path.join(tools, nsis.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1) ?? "NSIS", "Plugins", "x86-unicode");
const fixed = {
  "brimtail-studio.exe": exe,
  "core/main.mjs": path.join(root, "services", "core", "dist", "main.mjs"),
  "mcp/index.js": path.join(root, "services", "mcp-server", "dist", "index.js"),
  // The installer's own pages.
  "$PLUGINSDIR/modern-header.bmp": path.join(tauri, "installer", "header.bmp"),
  "$PLUGINSDIR/modern-wizard.bmp": path.join(tauri, "installer", "side.bmp"),
};
const SRC = "brimtail-source/"; // the source code in the installer: compared with the code you have here
const source = sourceFiles(root);
const from = (f) => fixed[f] ?? (f.startsWith(SRC) ? (source.includes(f.slice(SRC.length)) ? path.join(root, f.slice(SRC.length)) : "") : undefined) ?? (f.startsWith("$PLUGINSDIR/") ? path.join(plugins, path.basename(f)) : path.join(extra, /^(node|models)\//.test(f) ? f : `app/${f}`));
// The build tool marks a program that goes in an installer: NSS instead of UNK. The only change it makes.
const read = (p) => {
  const b = fs.readFileSync(p);
  if (path.basename(p) !== "brimtail-studio.exe") return b;
  const at = b.indexOf("__TAURI_BUNDLE_TYPE_VAR_NSS");
  if (at >= 0) b.write("UNK", at + 24, "latin1");
  return b;
};
const made = /^(uninstall\.exe|brimtail-studio\.exe\.WebView2\/)/; // written while installing or running

const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replaceAll("\\", "/"));
const same = [], different = [], unknown = [], skipped = [];
for (const f of files) {
  if (!temp && made.test(f)) skipped.push(f);
  else if (!fs.existsSync(from(f))) unknown.push(f);
  else (read(path.join(dir, f)).equals(read(from(f))) ? same : different).push(f);
}
const missing = [...Object.keys(fixed).filter((f) => !f.startsWith("$")), ...source.map((f) => SRC + f)].filter((f) => !files.includes(f));
if (temp) fs.rmSync(temp, { recursive: true, force: true });

const show = (title, list) => list.length && console.log(`\n${title}: ${list.length}\n${list.slice(0, 20).map((f) => `  ${f}`).join("\n")}${list.length > 20 ? `\n  and ${list.length - 20} more` : ""}`);
console.log(`\nThe same as your own build: ${same.length} of ${files.length} files`);
for (const f of ["brimtail-studio.exe", "core/main.mjs", "mcp/index.js"]) console.log(`  ${f}: ${same.includes(f) ? "same" : missing.includes(f) ? "MISSING" : "DIFFERENT"}`);
console.log(`  ${SRC}: ${same.filter((f) => f.startsWith(SRC)).length} of ${source.length} source files are the same as the code here`);
show("Different from your build", different);
show("Missing", missing);
show("Not in your build", unknown);
show("Made while installing or running, not compared", skipped);
const ok = !different.length && !unknown.length && !missing.length;
console.log(ok ? "\nEverything compared matches your own build." : "\nNot everything matches. Other versions of the build tools or Node.js also cause this: see README.md.");
process.exit(ok ? 0 : 1);
