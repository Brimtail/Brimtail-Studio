// Builds the Windows app (and the installer) without this PC's folder names in it. Rust normally writes
// the full path of every source file into the program, and those paths hold your Windows user name.
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const cargo = process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo");
const rustup = process.env.RUSTUP_HOME ?? path.join(os.homedir(), ".rustup");
const target = process.env.CARGO_TARGET_DIR ?? path.join(root, "apps", "desktop", "src-tauri", "target");
// The last one that fits is used, so the general one comes first.
const names = [[os.homedir(), "home"], [root, "brimtail"], [target, "target"], [cargo, "cargo"], [rustup, "rustup"]];
const flags = names.flatMap(([from, to]) => [...new Set([path.resolve(from), path.resolve(from).replaceAll("\\", "/")])].map((p) => `--remap-path-prefix=${p}=${to}`));
// /Brepro: no build time or random number in the program, so the same code and tools give the same file
// (that is how anyone can check the installer: scripts/check-installer.mjs).
flags.push("-Clink-arg=/PDBALTPATH:%_PDB%", "-Clink-arg=/Brepro");
const r = spawnSync("npm run tauri -w apps/desktop -- build " + process.argv.slice(2).join(" "), {
  cwd: root,
  shell: true,
  stdio: "inherit",
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
});
process.exit(r.status ?? 1);
