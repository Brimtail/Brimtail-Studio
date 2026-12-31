// Keeps a connected Claude chat's hands off the folder it was opened in: that one is the user's
// backup now. A hook in the chat's own settings runs this before every edit and shell command.
// Looking around there stays allowed. It reads a command as text, so a script that puts the path
// together itself can still get past it. (Codex has no such hook here: it only runs hooks the user
// trusted by hand, so it gets the rule in words.)

/** Runs by itself: `node backup-guard.cjs <settings.json>`, the hook's JSON on stdin; exit 2 = refused. */
export const BACKUP_GUARD = String.raw`
const fs = require("node:fs");
const path = require("node:path");
let raw = "";
process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  let conf, ev;
  try {
    conf = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    ev = JSON.parse(raw);
  } catch { process.exit(0); } // disconnected
  const under = (p, dir) => {
    const r = path.relative(path.resolve(dir).toLowerCase(), p.toLowerCase());
    return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
  };
  const abs = (p, cwd) => path.resolve(cwd, String(p).replace(/^["']|["']$/g, "").replace(/^\/([a-z])(?=\/|$)/i, "$1:/"));
  const backup = (p, cwd) => { const a = abs(p, cwd); return under(a, conf.backup) && !under(a, conf.work); };
  const refuse = () => {
    process.stderr.write("Blocked by Brimtail: " + conf.backup + " is the user's backup and is never touched. Work in the project's folder: " + conf.work + " (start shell commands with: cd \"" + conf.work.replace(/\\/g, "/") + "\" && ). Reading the backup is fine.");
    process.exit(2);
  };
  const tool = ev.tool_name || "", input = ev.tool_input || {};
  let cwd = ev.cwd || process.cwd();
  if (tool !== "Bash" && tool !== "PowerShell") {
    const file = input.file_path || input.notebook_path;
    if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool) && file && backup(file, cwd)) refuse();
    process.exit(0);
  }
  // One simple command per piece. Quotes aren't understood here: at worst something harmless is refused.
  const text = String(input.command || "").replace(/\\\r?\n/g, " ");
  const plain = text.replace(/\d?>\s*(&\d|\/dev\/null|\$null)|&>\s*\/dev\/null/g, " ");
  const LOOK = /^(ls|dir|cat|type|head|tail|less|more|wc|grep|rg|findstr|select-string|find|tree|du|stat|file|diff|cmp|sha\d+sum|md5sum|pwd|echo|test|\[|sort|uniq|cut|get-childitem|gci|get-content|gc|get-item|gi|test-path|resolve-path|get-filehash|measure-object|select-object|where-object|format-table|format-list|compare-object|true)$/i;
  const words = (c) => c.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  const bare = (w) => w.replace(/["']/g, "");
  const pieces = plain.split(/\r?\n|&&|\|\||[;|&]/).map((c) => c.trim()).filter(Boolean);
  const wrote = (c) => />/.test(c.replace(/"[^"]*"|'[^']*'/g, ""));
  const looks = (c) => LOOK.test(bare(words(c)[0] || "")) && !wrote(c) && !/\s-(delete|exec|execdir|ok|fprint\w*|o|i)\b|\$\(|\x60/i.test(c);
  const paths = (c) => words(c).flatMap((w) => [bare(w), bare(w).replace(/^[^=:]{2,}[=:]|^\d?>+/, ""), ...[...w.matchAll(/["']([^"']+)["']/g)].map((m) => m[1])]).filter(Boolean);
  const names = (c, at) => {
    const flat = c.replace(/[\\/]+/g, "/").toLowerCase();
    const dir = path.resolve(conf.backup).replace(/\\/g, "/").toLowerCase();
    const work = path.resolve(conf.work).replace(/\\/g, "/").toLowerCase();
    const forms = [dir, dir.replace(/^([a-z]):/, "/$1")];
    if (forms.some((d) => flat.split(d).slice(1).some((rest) => /^($|[^\w-])/.test(rest) && !(work.startsWith(dir + "/") && rest.startsWith(work.slice(dir.length)))))) return true;
    return paths(c).some((p) => /(^|[\\/])\.\.([\\/]|$)/.test(p) && backup(p, at));
  };
  for (const c of pieces) {
    const w = words(c).map(bare);
    if (/^(cd|chdir|pushd|set-location|sl|push-location)$/i.test(w[0] || "")) {
      const to = w.slice(1).find((x) => !/^-|^\/d$/i.test(x));
      if (to) cwd = abs(to, cwd);
      continue; // going there is fine, what's done there is checked
    }
    if (looks(c)) continue;
    if (backup(".", cwd)) refuse();
    if (!names(c, cwd)) continue;
    // Copying something out of it.
    if (/^(cp|copy|copy-item|cpi|robocopy|xcopy)$/i.test(w[0]) && !wrote(c)) {
      const args = w.slice(1).filter((x) => !/^[-/][a-z]+$/i.test(x));
      const last = /^robocopy$/i.test(w[0]) ? args[1] : args[args.length - 1];
      if (args.length > 1 && last && !backup(last, cwd) && !/-destination/i.test(c)) continue;
    }
    refuse();
  }
  process.exit(0);
});
`;
