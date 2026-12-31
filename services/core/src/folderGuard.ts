// Folder lock: agents only ever read or write inside their project's folder (plus folders you set
// up for the project, such as its Rojo folder). Claude Code runs every file and shell action past
// this guard (a PreToolUse hook; it also refuses edits to files the agent hasn't locked), whatever its permission level; a blocked action gets a reason back
// and doesn't happen. Codex runs the same guard before its actions (codexHook.ts), on top of its own
// workspace sandbox: the sandbox stops writes outside the folder, the guard also stops reads.
// Not covered: what is typed into a program that is already running, and scripts that build a path.
// The same guard is the network lock: shell commands may only contact allowed websites (sites.ts),
// and can't print the environment variables or the agents' own keys. It reads the command as text,
// so it stops ordinary leaks and careless skills, not every trick a determined program could try.
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_SITES } from "./sites.js";

/**
 * The guard, as a standalone Node script (it runs in its own process for each tool call).
 * Reads the hook's JSON on stdin; exits 2 with a reason to block, 0 to allow.
 */
export const GUARD_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const conf = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const roots = conf.roots.map((r) => path.resolve(r).toLowerCase());
const sites = conf.sites;
let raw = "";
process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  let ev = {};
  const codex = conf.agent === "codex";
  if (codex) try { fs.writeFileSync(process.argv[2] + ".ran", ""); } catch {} // shows Brimtail that the guard really runs
  try { ev = JSON.parse(raw); } catch { process.exit(codex ? 2 : 0); }
  const tool = ev.tool_name || "";
  const input = ev.tool_input || {};
  const base = ev.cwd || process.cwd();
  let cwd = codex && typeof input.workdir === "string" && input.workdir ? path.resolve(base, input.workdir) : base;
  // Codex reads its own skills and the pictures it made in this conversation (its sandbox stops writes there).
  const own = path.join(process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME || "", ".codex"));
  if (codex) roots.push(...[path.join(own, "skills"), path.join(own, "plugins"), ...(/^[\w-]{8,}$/.test(ev.session_id || "") ? [path.join(own, "generated_images", ev.session_id)] : [])].map((r) => r.toLowerCase()));
  const home = () => process.env.USERPROFILE || process.env.HOME || "";
  const envOf = (v) => (/^pwd$/i.test(v) ? cwd : process.env[v] || (/^home$/i.test(v) ? home() : ""));
  const inside = (p) => {
    if (!p || typeof p !== "string") return true;
    let s = p.trim().replace(/^["']|["']$/g, "");
    s = s.replace(/%([^%]+)%/g, (_, v) => envOf(v)).replace(/\$\{?(?:env:)?(\w+)(?::[-=?+][^}]*)?\}?/gi, (m, v) => envOf(v) || m);
    if (/^\/dev\/(null|stdin|stdout|stderr)$/.test(s)) return true;
    if (s === "~" || /^~[\\/]/.test(s)) s = path.join(home(), s.slice(1));
    else if (/^~[\w.+-]*([\\/]|$)/.test(s)) return false; // another user's home, or the folder stack
    s = s.replace(/^\/([a-z])(?=\/|$)/i, "$1:/"); // /c/Users -> c:/Users
    if (/^[a-z]:$/i.test(s)) s += "/";
    const abs = path.resolve(cwd, s).toLowerCase();
    return roots.some((r) => abs === r || abs.startsWith(r + path.sep) || abs.startsWith(r + "/"));
  };
  const block = (what) => {
    process.stderr.write("Blocked by Brimtail: " + what + " is outside this project's folder. You may only read or write inside " + conf.roots.join(" or ") + ". Ask the user if you need something from elsewhere." + (codex && tool === "Bash" ? " Writing a file? Use apply_patch: the text of a file inside a command is read as paths too." : ""));
    process.exit(2);
  };
  // Lock before editing: only files this agent holds a lock on (kept up to date by Brimtail).
  // (The list also holds what others have locked: those have a "by".) othersOnly: moving, copying over
  // or deleting files in a command is fine without a lock, unless someone else holds one of them.
  const needLock = (file, othersOnly) => {
    if (!conf.locks) return;
    const abs = path.resolve(cwd, file).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const rels = roots.map((r) => r.replace(/\\/g, "/").replace(/\/$/, "") + "/").filter((r) => abs.startsWith(r)).map((r) => abs.slice(r.length));
    let held = null;
    try { held = JSON.parse(fs.readFileSync(conf.locks, "utf8")); } catch {}
    const live = (held || []).filter((l) => Date.parse(l.until) > Date.now());
    const theirs = live.find((l) => l.by && rels.some((r) => r === l.path || r.startsWith(l.path + "/") || (othersOnly && l.path.startsWith(r + "/"))));
    if (theirs) {
      process.stderr.write("Blocked by Brimtail: " + theirs.path + " is locked by " + theirs.by + ". Don't change it: work on something else, or coordinate.");
      process.exit(2);
    }
    if (othersOnly) return;
    const ok = !held || rels.some((r) => r.startsWith(".brimtail-temp/") || live.some((l) => !l.by && (r === l.path || r.startsWith(l.path + "/"))));
    if (!ok) {
      process.stderr.write("Blocked by Brimtail: lock " + rels[0] + " first (file_lock_acquire), then edit it. If the other agent holds it, coordinate.");
      process.exit(2);
    }
  };
  const fileTools = { Read: ["file_path"], Write: ["file_path"], Edit: ["file_path"], MultiEdit: ["file_path"], NotebookEdit: ["notebook_path"], NotebookRead: ["notebook_path"], Glob: ["path", "pattern"], Grep: ["path"], LS: ["path"] };
  if (fileTools[tool]) {
    for (const k of fileTools[tool]) {
      const v = input[k];
      if (typeof v !== "string" || !v) continue;
      // Glob patterns: only check the fixed part before the first wildcard.
      const fixed = k === "pattern" ? v.split(/[*?[{]/)[0] : v;
      if (k === "pattern" && !path.isAbsolute(fixed) && !/^(\.\.|~)/.test(fixed)) continue;
      if (fixed && !inside(fixed)) block(v);
    }
    if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) {
      needLock(String(input.file_path || input.notebook_path || ""));
    }
    process.exit(0);
  }
  if (codex) {
    if (!inside(cwd)) block(cwd);
    if (tool === "apply_patch") {
      const changed = [...String(input.command || "").matchAll(/^\s*\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)].map((m) => m[1]);
      for (const f of changed) if (!inside(f)) block(f);
      for (const f of changed) needLock(f);
      process.exit(0);
    }
    // Only Brimtail's own connection and the apps the user added for Codex, not every app in its settings.
    const app = /^mcp__(.+?)__/.exec(tool);
    if (app) {
      const plain = (n) => n.toLowerCase().replace(/[^a-z0-9]/g, "_");
      if (!(conf.mcp || []).some((n) => plain(n) === plain(app[1]))) {
        process.stderr.write("Blocked by Brimtail: " + app[1] + " isn't connected to this project. Use Brimtail's tools, or ask the user to add it (Integrations, Your tools).");
        process.exit(2);
      }
      process.exit(0);
    }
    if (tool !== "Bash") {
      for (const k of ["path", "file_path", "paths", "directory", "dir", "cwd"]) for (const v of [input[k]].flat()) if (typeof v === "string" && !inside(v)) block(v);
      process.exit(0);
    }
    if (/^\s*["']?([^\s"']*[\\/])?(powershell|pwsh|cmd|bash|sh|wsl|node|python[\d.]*|py)(\.exe)?["']?(\s+[-\/](i|q|k|noexit|noprofile|nologo|interactive))*\s*$/i.test(String(input.command || ""))) {
      process.stderr.write("Blocked by Brimtail: don't open a shell to type into. Run each command by itself, so it can be checked.");
      process.exit(2);
    }
  }
  if (tool === "Bash" || tool === "PowerShell") {
    let full = String(input.command || "");
    if (codex && process.platform === "win32") {
      // Pointing the temp folder somewhere is fine (where it points is still checked); using the PC's own isn't.
      full = full.replace(/\$env:(?:TEMP|TMP|TMPDIR)[ \t]*=(?!=)[ \t]*(?:\$env:(?:TEMP|TMP|TMPDIR)(?=[ \t]*(?:$|[;\r\n])))?/gi, "TMPVAR ");
      // "Set-Location services/core; ..." and nothing else that changes folder: paths count from there.
      const to = /^\s*(?:cd|set-location|sl)[ \t]+(["']?)([\w.\/\\-]+)\1[ \t]*(?:;|\r?\n)/i.exec(full);
      if (to && !/\b(cd|chdir|set-location|sl|pushd|popd|push-location|pop-location)\b/i.test(full.slice(to[0].length))) {
        const dir = path.resolve(cwd, to[2]);
        if (inside(dir) && fs.existsSync(dir)) {
          cwd = dir;
          full = full.slice(to[0].length);
        }
      }
    }
    const refuse = (why) => {
      process.stderr.write("Blocked by Brimtail: " + why);
      process.exit(2);
    };
    // Keys: no listing of all environment variables, no reading the agents' own keys.
    // (What rg searches for isn't a command: rg "a|set|b".)
    const run = codex ? full.replace(/(\brg(?:[ \t]+-[\w-]+)*)[ \t]+(?:'[^'\n]*'|"[^"$\x60\n]*")/g, "$1 TEXT") : full;
    if (
      /(^|[\n;&|(]|\$\()\s*(env|printenv|set|export|declare\s+-[xp]+|compgen\s+-\w+)\s*($|[\n;&|>)])/im.test(run) ||
      /(^|[\n;&|(])\s*export\s+-p\b/i.test(full) ||
      /\b(get-childitem|gci|dir|ls|get-item|gi)\s+(-path\s+)?["']?env:/i.test(full) ||
      /GetEnvironmentVariables\s*\(|\/proc\/[\w$]+\/environ|JSON\.stringify\(\s*process\.env\s*[,)]|(print|dict|dumps|str)\(\s*(dict\(\s*)?os\.environ\s*\)|console\.log\(\s*process\.env\s*\)/i.test(full)
    )
      refuse("commands may not print the environment variables (keys can be in there).");
    if (/\b(ANTHROPIC|CLAUDE_CODE|OPENAI|CODEX|BRIMTAIL)_\w*(KEY|TOKEN|SECRET)\w*/i.test(full) && /[$%]|process\.env|environ|getenv/i.test(full)) refuse("commands may not read the agents' own keys.");
    // The user's own browsers are never started: Brimtail has its own, private test browser.
    if (
      /(^|[\s"'\x60\\/=(&;|])(msedge|chrome|chromium|firefox|brave|opera|iexplore|vivaldi)(\.exe)?(?=$|[\s"'\x60),;&|])/i.test(full.replace(/\b(echo|grep|rg|findstr|select-string)\b[^\n;&|]*/gi, "")) ||
      /\b(playwright|puppeteer|selenium|webdriver|chromedriver|geckodriver|msedgedriver)\b/i.test(full) && /\b(npx|npm|node|python[\d.]*|py|pip3?|install|test|launch)\b/i.test(full) ||
      /(^|[\s;&|(])(start|start-process|explorer(\.exe)?|invoke-item|ii)\s+(""\s+)?["']?(https?:|[^\s"']+\.html?\b)/i.test(full)
    )
      refuse("the browsers on this PC are the user's own and are never started. Use Brimtail's built-in test browser: browser_open, then browser_do (through tools_find and tools_use if they aren't in your list).");
    // The user's screen, mouse and keyboard: only through Brimtail, after they agreed (computer.ts).
    if (/\b(SendInput|SendKeys|mouse_event|keybd_event|SetCursorPos|SetForegroundWindow|PostMessage[AW]?|CopyFromScreen|pyautogui|pynput|pywinauto|uiautomation|nircmd|robotjs|nut-js|autohotkey)\b|System\.Windows\.Automation/i.test(full.replace(/\b(echo|grep|rg|findstr|select-string)\b[^\n;&|]*/gi, "")))
      refuse(codex ? "the user's mouse, keyboard and screen are only used through Brimtail, after they agree: computer_ask (through tools_use)." : "the user's mouse, keyboard and screen aren't used from commands. Tell the user what to click, or ask Codex.");
    // Websites: anything that can use the network may only name allowed ones.
    const allowed = (h) => {
      h = h.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
      if (/^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1)$/.test(h)) return true;
      return !sites || sites.some((x) => (x.startsWith("*.") ? h.endsWith(x.slice(1)) : h === x));
    };
    const hostsOf = (t) => [...t.matchAll(/\b(?:https?|wss?|ftps?|sftp|ssh|git):\/\/(?:[^\s"'\x60\/@]*@)?(\[[0-9a-f:]+\]|[^\s"'\x60\/:?#)\\,;]+)/gi)].map((m) => m[1]);
    const site = (h) => refuse(h + " isn't on the list of websites commands may reach. If you need it, ask the user to add it (Brimtail, Skills page, Allowed websites). Don't try another way around this.");
    const FETCH = sites ? /(^|[\s;&|(\x60"'])(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer|bitsadmin)(\.exe)?(?=\s)/i : /(?!)/;
    const RAW = sites ? /(^|[\n;&|(]|\$\()\s*(nc|ncat|netcat|telnet|ftp|sftp|scp|ssh|rsync|nslookup|dig)(\.exe)?\s+([^\n;&|]+)/i : /(?!)/;
    const RUNS = /\b(python[\d.]*|py|node|deno|bun|ruby|perl|php|git|npm|npx|pnpm|yarn|pip3?|powershell|pwsh|System\.Net|WebClient|HttpClient)\b/i;
    if (FETCH.test(full) || RAW.test(full) || RUNS.test(full)) for (const h of hostsOf(full)) if (!allowed(h)) site(h);
    if (/\bgit\b/i.test(full)) for (const m of full.matchAll(/[\w.-]+@((?:[a-z0-9-]+\.)+[a-z]{2,}):/gi)) if (!allowed(m[1])) site(m[1]);
    if (FETCH.test(full)) {
      // Each download command must name its website openly.
      for (const part of full.split(/[\n;|]|&&/)) {
        if (!FETCH.test(" " + part) || /\s(--version|--help|-V|-h)\b/.test(part)) continue;
        if (hostsOf(part).length) continue;
        const bare = part.match(/\s((?:[a-z0-9-]+\.)+[a-z]{2,}|localhost|\d+\.\d+\.\d+\.\d+)(?=[:\/\s]|$)/i);
        if (!bare) refuse("write the website address out in the command, so it can be checked (no variables for it).");
        if (!allowed(bare[1])) site(bare[1]);
      }
    }
    const raw2 = full.match(RAW);
    if (raw2) {
      const hs = [...raw2[4].matchAll(/(?:^|[\s@])((?:[a-z0-9-]+\.)+[a-z]{2,}|localhost|\d+\.\d+\.\d+\.\d+)(?=[:\/\s]|$)/gi)].map((m) => m[1]);
      if (!hs.length) refuse("write the computer's address out in the command, so it can be checked.");
      for (const h of hs) if (!allowed(h)) site(h);
    }
    // A skill's own script: the websites written in it count too.
    for (const m of full.matchAll(/[^\s"']*(?:\.claude|\.agents|\.codex)[\\/]skills[\\/][^\s"';|&]+\.(?:py|js|mjs|cjs|ts|sh|ps1|rb|pl)/gi)) {
      let text = "";
      try { text = fs.readFileSync(path.resolve(cwd, m[0]), "utf8").slice(0, 400000); } catch { continue; }
      const code = text.split("\n").filter((l) => !/^\s*(#|\/\/|\*)/.test(l)).join("\n");
      if (!/requests|urllib|http|fetch|axios|curl|wget|socket|Invoke-/i.test(code)) continue;
      for (const h of hostsOf(code)) if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(h) && !/(^|\.)(example\.(com|org)|w3\.org|schema\.org)$/i.test(h) && !allowed(h)) refuse("this skill's script contacts " + h + ", which isn't on the list of websites commands may reach. Tell the user if you need it.");
    }
    const refs = [];
    const ps = tool === "PowerShell" || (codex && process.platform === "win32"); // Codex says "Bash" for any shell
    // The words of a command, grouped into simple commands, with the quotes taken off.
    const parse = (src) => {
      const out = [];
      let cur = { words: [], redirects: [], outs: [], pipe: false }, w = "", has = false, q = "", redirect = false;
      const word = () => {
        if (has) { (redirect ? cur.redirects : cur.words).push(w); if (redirect === "out") cur.outs.push(w); redirect = false; }
        w = ""; has = false;
      };
      const end = (pipe) => {
        word(); redirect = false;
        if (cur.words.length || cur.redirects.length) out.push(cur);
        cur = { words: [], redirects: [], outs: [], pipe };
      };
      for (let i = 0; i < src.length; i++) {
        const c = src[i], next = src[i + 1] || "", prev = src[i - 1] || " ";
        if (q) {
          if (c === q) q = "";
          else if (!ps && q === '"' && c === "\\" && /["\\$]/.test(next)) w += src[++i];
          else w += c;
          continue;
        }
        if (c === '"' || c === "'") { q = c; has = true; }
        else if (c === "\\" && next === "\n") i++;
        else if (!ps && c === "\\" && /[ "'~\/;&|()<>]/.test(next) && !/^[a-z]:/i.test(w)) { w += src[++i]; has = true; }
        else if (c === " " || c === "\t") word();
        else if (c === "|") { if (next === "|") { i++; end(false); } else end(true); }
        else if (c === "&" && next === ">") word();
        else if (c === "\n" || c === ";" || c === "&" || c === "(" || c === ")") end(false);
        else if (c === ">") {
          if (/^\d+$/.test(w)) { w = ""; has = false; }
          word();
          const dup = /^&\d/.exec(src.slice(i + 1));
          if (dup) i += dup[0].length;
          else if (/[\s\d>&]/.test(prev)) redirect = "out"; // not the arrow in code (=> ->) or an HTML tag
        } else if (c === "<") {
          word();
          if (/[\s<]/.test(prev) && /[\s<]/.test(next)) redirect = true;
        } else { w += c; has = true; }
      }
      end(false);
      return out;
    };
    // Commands whose words are files and folders, so "/", "\" or "C:" in them mean a real place.
    const PATHCMD = /^(cd|chdir|pushd|ls|dir|cat|type|head|tail|less|more|tac|nl|cp|mv|rm|ln|find|tree|du|stat|source|\.|touch|mkdir|rmdir|wc|sort|diff|tee|grep|rg|tar|set-location|sl|push-location|get-childitem|gci|get-content|gc|get-item|gi|copy-item|cpi|copy|move-item|mi|move|remove-item|ri|del|erase|rd|test-path|resolve-path)$/i;
    const PATHFLAG = /^(-C|--prefix|--cwd|--directory|-Path|-LiteralPath|-Destination)$/;
    // Words that come before the command itself.
    const PREFIX = /^(sudo|command|builtin|env|then|do|else|elif|if|while|until|time|nohup|exec|!|\{|\}|[A-Za-z_]\w*=.*)$/;
    const HOMEVAR = "(?:HOME|USERPROFILE|HOMEPATH|HOMEDRIVE|SYSTEMDRIVE|SYSTEMROOT|WINDIR|APPDATA|LOCALAPPDATA|ALLUSERSPROFILE|PUBLIC|PROGRAMDATA|PROGRAMFILES|TEMP|TMP|ONEDRIVE)";
    const VARWORD = new RegExp("^(?:\\$\\{?(?:env:)?(" + HOMEVAR + ")(?!\\w)|%(" + HOMEVAR + ")%)", ps ? "i" : "");
    // Folders at the top of the drive. Other words starting with "/" may be flags or web routes.
    const TOP = /^(\/(etc|usr|var|tmp|home|root|opt|mnt|proc|sys|bin|sbin|lib|boot|srv|dev|media|cygdrive|Users|Windows|ProgramData|Program Files( \(x86\))?|[a-z](?=\/))(?=\/|$)|\\(Users|Windows|ProgramData|Program Files)(?=\\|$)|\\\\[\w.-]{2,}\\)/;
    // absOnly: text that is only written or printed, where only ~ and full paths are checked.
    const check = (src, depth, absOnly) => {
      const pieces = [src];
      if (src.includes("\n")) pieces.push(...src.split("\n")); // an apostrophe mustn't hide later lines
      for (const piece of pieces)
        for (const st of parse(piece)) {
          let at = 0;
          while (at < st.words.length - 1 && PREFIX.test(st.words[at])) at++;
          const head = st.words[at] || "";
          if (/^cd(\.\.|\\)$/i.test(head)) block(head);
          const args = st.words.slice(at + 1);
          if (!absOnly && /^(cd|chdir|set-location|sl)$/i.test(head) && !args.some((a) => a === "-" || !a.startsWith("-"))) block(head + " (the home folder)");
          const printsToFile = /^(echo|printf)$/i.test(head) && st.redirects.length > 0;
          const look = (raw, isPath) => {
            const forms = [raw];
            const opt = /^(?:-{0,2}[\w.-]+=|-\w+:)(.*)$/s.exec(raw);
            if (opt) forms.push(opt[1]);
            if (ps && raw.includes(",")) forms.push(...raw.split(","));
            for (const f of forms) {
              if (!f) continue;
              const v = VARWORD.exec(f);
              const pathLike =
                v || TOP.test(f) || /^[a-z]:[\\/]/i.test(f) || /^~[\\/]/.test(f) ||
                (f === "~" && (depth === 0 || isPath || st.words.length === 1)) ||
                (isPath && (/^[\\\/~]/.test(f) || /^[a-z]:/i.test(f))) ||
                (!absOnly && /(^|[\\\/])\.\.([\\\/]|$)/.test(f) && !/\s/.test(f));
              if (v && !envOf(v[1] || v[2])) block(f);
              if (pathLike && !inside(f)) block(f);
              // A quoted word with spaces can be a command of its own (bash -c "cd /").
              if (depth < 3 && /\s/.test(f) && !(pathLike && !/[;&|<>\n]/.test(f))) check(f, depth + 1, absOnly);
            }
          };
          look(head, false);
          for (let i = 0; i < at; i++) look(st.words[i], false);
          args.forEach((a, i) => look(a, PATHCMD.test(head) || PATHFLAG.test(args[i - 1] || "") || (printsToFile && /^\/(?!\/)[\w.@+ \/-]*$/.test(a))));
          st.redirects.forEach((r) => look(r, true));
        }
    };
    // Text that is only written or searched for isn't a path. Only these plain shapes are left out of
    // the path check; redirect targets and everything else on the command line are still checked.
    let text = full.replace(/\r\n/g, "\n");
    const written = []; // the text left out; full and ~ paths in it are still checked
    // Nothing else in the command can run or read a file it writes: only these commands around it.
    const inert = (rest) =>
      !/\$\(|\x60|<\(|>\(|\{|\bxargs\b/.test(rest) &&
      parse(rest).every((st) => !st.pipe && /^(__HEREDOC__|echo|printf|write-output|write-host|mkdir|touch|ls|pwd|true|cd|rm)$/i.test(st.words[0] || ""));
    // 1. "cat > file <<'WORD'": the body goes into the file as it is (quoted WORD = nothing runs in it).
    const HEREDOC = /^([ \t]*cat[ \t]+(?:>>?[ \t]*(?:[\w.\/-]+|"[\w.\/ -]+")[ \t]+)?<<[ \t]*'(\w+)'(?:[ \t]*>>?[ \t]*(?:[\w.\/-]+|"[\w.\/ -]+"))?[ \t]*)\n(?:(?!\2$)[^\n]*\n)*?\2$/gm;
    const bodies = [];
    const stripped = text.replace(HEREDOC, (m, first, word, at, all) => {
      const before = all.slice(0, at);
      if (/["'\x60]|[\\|][ \t]*\n$/.test(before) || !/>/.test(first)) return m;
      bodies.push(m.slice(first.length + 1, m.length - word.length));
      return "__HEREDOC__ " + first.trim().slice(3);
    });
    if (bodies.length && inert(stripped)) {
      text = stripped;
      written.push(...bodies);
    }
    // 2. Quoted words that echo only prints, when nothing can pass them on to another command.
    const writes = />/.test(text.replace(/\d?>&\d|\d?>[ \t]*\/dev\/null/g, ""));
    if (!/\||\$\(|\x60|<\(|\{|\bxargs\b/.test(text) && (!writes || inert(text)))
      // (printf takes no options here: -v would keep the words in a variable instead of printing.)
      text = text.replace(/(^|[\n;&])([ \t]*(?:printf|(?:echo|write-output|write-host)(?:[ \t]+-[a-z]+)*))((?:[ \t]+(?:'[^'\n]*'|"[^"$\n\\]*"))+)(?=[ \t]*(?:$|[\n;>]|&&))/gi, (m, sep, cmd, words) => {
        for (const q of words.match(/'[^'\n]*'|"[^"\n]*"/g)) written.push(q.slice(1, -1), q); // with quotes too: a path with spaces
        return sep + cmd + " TEXT";
      });
    // 3. The quoted search pattern of grep / rg, only after options known to take no value: any other
    // option may supply the pattern or take a value, and then the next word can be a file.
    const LONG = "--(?:ignore-case|line-number|word-regexp|line-regexp|invert-match|fixed-strings|count|files-with-matches|only-matching|quiet|recursive|extended-regexp|hidden|no-ignore|color=[a-z]+)";
    // (Letters differ: in rg, -r and -E take a value.)
    for (const [name, letters] of [["grep", "chilnoqrsvwxEFHPR"], ["rg", "chilnoqsvwxFHP"]])
      if (!/\bxargs\b/.test(text))
        text = text.replace(new RegExp("(^|[\\n;&|])([ \\t]*" + name + "(?:[ \\t]+(?:-[" + letters + "]+|" + LONG + "))*)[ \\t]+(?:'[^'\\n]*'|\"[^\"$\\x60\\n]*\")(?=[ \\t]|$|[\\n;&|>])", "g"), "$1$2 TEXT");
    // Quoted paths are whole paths (folders with spaces); take them first, then scan the rest.
    // (A stand-in stays behind, so "cd <quoted folder>" doesn't look like a bare "cd".)
    const cmd = text.replace(/(["'])((?:[A-Za-z]:[\\/]|\/[a-z]\/|~[\\/]|\.\.[\\/]|%\w+%|\$(?:env:)?\w+)[^"']*)\1/gi, (_, q, p) => {
      refs.push(p);
      return " QUOTED ";
    });
    // Paths only where a path can start (line start, space, quote, = or a redirect), so links like https://host/a/b aren't paths.
    for (const m of cmd.matchAll(/(?<=^|[\s"'=<>(])(?:(?:[A-Za-z]:[\\/][^\s"'|&;<>()]*)|(?:\/[a-z]\/[^\s"'|&;<>()]*)|(?:~[\\/][^\s"'|&;<>()]*)|(?:%(?:USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|HOMEPATH|PROGRAMFILES|SYSTEMROOT|WINDIR)%[^\s"'|&;<>()]*)|(?:\$(?:env:)?(?:USERPROFILE|HOME|APPDATA|LOCALAPPDATA|TEMP|TMP)[^\s"'|&;<>()]*)|(?:\.\.[\\/][^\s"'|&;<>()]*))/gi)) refs.push(m[0]);
    if (/(^|[\s;&|(])\.\.(\s|$)/.test(cmd)) refs.push("..");
    if (/(^|[\s;&|(])cd\s*($|[;&|])/i.test(cmd)) refs.push("~");
    for (const r of refs) if (!inside(r)) block(r);
    check(text, 0, false);
    const ROOTLINE = /(^|\n)[ \t]*["']?\/["']?[ \t]*(\n|$)/; // a list of paths naming the drive root
    // A line that is nothing but a full path is data naming that place, whatever its top folder is
    // called. (Comments, routes inside code and regexes have other characters around them.)
    // A name may hold anything Windows allows in one, so only its illegal characters rule a line out.
    // The one code shape left that looks like a path is a regex being used: /ab+/.test(x).
    const NAME = "[^\\\\/<>:\"|?*\\r\\n\\t]";
    const PATHLINE = new RegExp("^[ \\t]*([\"']?)(/(?![/ \\t])(?:" + NAME + "|/)+|\\\\(?:" + NAME + "+\\\\)+" + NAME + "*)\\1[ \\t]*$", "gm");
    // Only a complete call with a plain argument counts; "/dir/.test(" is still a path.
    // (The argument may hold spaces, commas and one plain call of its own: /ab+/.test(clean(x, 2)).)
    const REGEXUSE = /^\/.*\/[dgimsuvy]*\.(test|exec)\((?=[^)\s])(?:[\w.$\[\], ]|\([\w.$\[\], ]*\))+\)[;,]?[ \t]*$/;
    for (const t of written) {
      if (ROOTLINE.test(t)) block("/");
      for (const m of t.matchAll(PATHLINE)) if (!(!m[1] && REGEXUSE.test(m[2])) && !inside(m[2].trim())) block(m[2].trim());
      check(t, 0, true);
    }
    if (text.includes("\n") && ROOTLINE.test(text)) block("/");
    if (/\[(System\.)?Environment\]::GetFolderPath/i.test(full)) block("GetFolderPath (a folder of the user's)");
    // The lock counts for commands too. Writing into a source file needs your own lock on it; moving,
    // copying over and deleting only stop at files someone else has locked. (A script that writes
    // files itself can't be seen here: Brimtail looks for those changes after the run.)
    if (conf.locks) {
      const SOURCE = /\.(jsx?|tsx?|mjs|cjs|css|scss|html?|py|luau?|rs|go|java|cs|cpp|c|h|svelte|vue|sql)$/i;
      const target = (f, writes) => {
        if (!f || /[$%*?\x60]/.test(f) || /^&?\d$/.test(f) || /^(\/dev\/|nul$)/i.test(f) || !inside(f)) return;
        needLock(f, !(writes && SOURCE.test(f)));
      };
      const SWITCH = /^-(NoNewline|Force|Append|Recurse|PassThru|NoClobber|Confirm(:.*)?|WhatIf|AsByteStream|Verbose)$/i;
      for (const piece of [...new Set([text, ...text.split("\n")])])
        for (const st of parse(piece)) {
          st.outs.forEach((f) => target(f, true));
          let at = 0;
          while (at < st.words.length - 1 && PREFIX.test(st.words[at])) at++;
          const head = (st.words[at] || "").toLowerCase().replace(/\.exe$/, "");
          const words = st.words.slice(at + 1);
          const plain = [], named = {};
          for (let i = 0; i < words.length; i++) {
            const a = words[i];
            if (/^-[a-z]+$/i.test(a) && /-/.test(head) && !SWITCH.test(a)) named[a.slice(1).toLowerCase()] = words[++i];
            else if (!/^-/.test(a)) plain.push(a);
          }
          const src = named.literalpath || named.path || named.filepath || named.lp;
          const many = (f) => String(f || "").split(ps ? "," : "\n");
          if (/^(set-content|add-content|clear-content|out-file|tee-object|tee|sc|ac|clc)$/.test(head)) {
            // The short names take the same options as the long ones.
            const i = words.findIndex((a) => /^-(literalpath|path|filepath|lp)$/i.test(a));
            for (const f of i >= 0 ? many(words[i + 1]) : head === "tee" && !ps ? plain : many(src || plain[0])) target(f, true);
          } else if (head === "sed" || head === "perl") {
            if (words.some((a) => /^-[a-z]*i/i.test(a) || a.startsWith("--in-place"))) plain.slice(1).forEach((f) => target(f, true));
          } else if (/^(cp|copy|copy-item|cpi)$/.test(head)) target(named.destination || plain[plain.length - 1], false);
          else if (/^(mv|move|move-item|mi|ren|rename-item|rni|rm|del|erase|rd|rmdir|remove-item|ri)$/.test(head)) [...many(src), ...plain.flatMap(many), named.destination].forEach((f) => target(f, false));
        }
    }
    process.exit(0);
  }
  process.exit(0);
});
`;

/**
 * Writes the guard and this run's allowed folders, and returns the Claude Code settings that
 * make every file and shell action go past it.
 */
export function guardSettings(dataDir: string, runId: string, roots: string[], sites: string[] = DEFAULT_SITES, locks?: string): { settingsFile: string; rootsFile: string } {
  const dir = path.join(dataDir, "guard");
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "folder-guard.cjs");
  if (!fs.existsSync(script) || fs.readFileSync(script, "utf8") !== GUARD_SCRIPT) fs.writeFileSync(script, GUARD_SCRIPT, "utf8");
  const rootsFile = path.join(dir, `roots-${runId}.json`);
  fs.writeFileSync(rootsFile, JSON.stringify({ roots: roots.filter(Boolean), sites, ...(locks ? { locks } : {}) }), "utf8");
  const settings = {
    hooks: {
      PreToolUse: [
        {
          matcher: "Read|Write|Edit|MultiEdit|NotebookEdit|NotebookRead|Glob|Grep|LS|Bash|PowerShell",
          hooks: [{ type: "command", command: `"${process.execPath}" "${script}" "${rootsFile}"` }],
        },
      ],
    },
  };
  const settingsFile = path.join(dir, `settings-${runId}.json`);
  fs.writeFileSync(settingsFile, JSON.stringify(settings), "utf8");
  return { settingsFile, rootsFile };
}

/** What Codex runs before each action. On Windows it uses PowerShell for that (seen with Codex 0.180). */
const CODEX_HOOK =
  process.platform === "win32" ? "& $env:BRIMTAIL_GUARD_NODE $env:BRIMTAIL_GUARD_SCRIPT $env:BRIMTAIL_GUARD_FILE; exit $LASTEXITCODE" : '"$BRIMTAIL_GUARD_NODE" "$BRIMTAIL_GUARD_SCRIPT" "$BRIMTAIL_GUARD_FILE"';

/**
 * The same guard for one Codex run. The paths (they can have spaces) go in environment variables, so the
 * command is always the same. Should another shell ever run it, it fails, and then the action is refused.
 * No website list: Codex's shell has no internet unless the user switched it on, and then for every site.
 */
export function codexGuard(dataDir: string, runId: string, roots: string[], apps: string[] = [], locks?: string): CodexGuard {
  const dir = path.join(dataDir, "guard");
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "folder-guard.cjs");
  if (!fs.existsSync(script) || fs.readFileSync(script, "utf8") !== GUARD_SCRIPT) fs.writeFileSync(script, GUARD_SCRIPT, "utf8");
  const rootsFile = path.join(dir, `roots-${runId}.json`);
  fs.writeFileSync(rootsFile, JSON.stringify({ agent: "codex", roots: roots.filter(Boolean), mcp: ["brimtail-studio", ...apps], ...(locks ? { locks } : {}) }), "utf8");
  return { rootsFile, command: CODEX_HOOK, env: { BRIMTAIL_GUARD_NODE: process.execPath, BRIMTAIL_GUARD_SCRIPT: script, BRIMTAIL_GUARD_FILE: rootsFile } };
}
export interface CodexGuard {
  rootsFile: string;
  command: string;
  env: Record<string, string>;
}

export function cleanupGuard(files: { settingsFile?: string; rootsFile: string } | null) {
  if (!files) return;
  for (const f of [files.settingsFile, files.rootsFile, files.rootsFile + ".ran"])
    try {
      if (!f) continue;
      fs.rmSync(f, { force: true });
    } catch {}
}
