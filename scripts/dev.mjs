// Browser dev mode: starts the studio core + the Vite UI with a fresh per-launch secret.
// For the real desktop window use `npm run tauri:dev -w apps/desktop` (the Rust shell starts the core itself).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const secret = randomBytes(32).toString("base64url");
const port = process.env.BRIMTAIL_PORT ?? "47821";
const node = process.execPath;

const core = spawn(node, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "services/core/src/main.ts"], {
  cwd: root,
  env: { ...process.env, BRIMTAIL_ADMIN_SECRET: secret, BRIMTAIL_PORT: port },
  stdio: ["ignore", "inherit", "inherit"],
});

const vite = spawn(node, [path.join(root, "node_modules/vite/bin/vite.js")], {
  cwd: path.join(root, "apps/desktop"),
  env: { ...process.env, VITE_BRIMTAIL_PORT: port, VITE_BRIMTAIL_SECRET: secret },
  stdio: "inherit",
});

const stop = () => {
  core.kill();
  vite.kill();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
core.on("exit", (c) => { console.error(`[dev] core exited (${c})`); vite.kill(); process.exit(c ?? 1); });
vite.on("exit", () => { core.kill(); process.exit(0); });
