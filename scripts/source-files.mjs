// Which files are Brimtail's source code: the same ones as on GitHub. The installer carries them in
// "brimtail-source", so anyone can read them there. Only what is listed here goes in, never something
// that building, or using this folder as a project, left behind (that could hold a key).
import fs from "node:fs";
import path from "node:path";

const top = /^(\.gitattributes|\.gitignore|ARCHITECTURE\.md|LICENSE|README\.md|SECURITY\.md|THIRD-PARTY-LICENSES\.txt|package(-lock)?\.json|tsconfig\.base\.json|vitest\.config\.ts|apps|docs|packages|scripts|services|tests)$/;
const skipFolder = /(^|\/)(node_modules|dist|target|\.[^/]+)$|^apps\/desktop\/src-tauri\/(gen|bundle-extra)$/;
const skipFile = /\.(log|sqlite|sqlite-.*|key|pem)$|(^|\/)(\.env(\..*)?|\.mcp\.json)$/;

export function sourceFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const f = dir ? `${dir}/${e.name}` : e.name;
      if (!dir && !top.test(f)) continue;
      if (e.isDirectory()) {
        if (!skipFolder.test(f)) walk(f);
      } else if (e.isFile() && !skipFile.test(f)) out.push(f);
    }
  };
  walk("");
  return out.sort();
}
