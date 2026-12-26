// テスト公開用の単一HTMLを生成する。
// 正本はモジュール分割されたソースであり、これは配布用バンドル。
// import / export を取り除いて依存順に連結するだけの単純な方式なので、
// モジュール間でトップレベル名が衝突しないことが前提。

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const MODULES = [
  "js/config.js",
  "js/ids.js",
  "js/protocol.js",
  "js/state.js",
  "js/transport-peerjs.js",
  "js/session.js",
  "js/app.js",
];

function stripModuleSyntax(source) {
  return source
    .replace(/^import[\s\S]*?from\s+"[^"]+";\s*$/gm, "")
    .replace(/^export\s+(?=(const|let|var|function|class)\s)/gm, "")
    .trim();
}

const bundle = MODULES.map((path) => {
  const source = readFileSync(join(root, path), "utf8");
  return `// ===== ${path} =====\n${stripModuleSyntax(source)}`;
}).join("\n\n");

const html = readFileSync(join(root, "index.html"), "utf8");
const css = readFileSync(join(root, "styles.css"), "utf8");

const single = html
  .replace('<link rel="stylesheet" href="./styles.css">', `<style>\n${css}\n</style>`)
  .replace(
    '<script type="module" src="./js/app.js"></script>',
    `<script type="module">\n${bundle}\n</script>`
  );

if (single.includes("./js/app.js") || single.includes("./styles.css")) {
  throw new Error("バンドルに外部参照が残っています");
}

mkdirSync(join(root, "dist"), { recursive: true });
const outPath = join(root, "dist", "kotoba-duet-test.html");
writeFileSync(outPath, single);
console.log("生成しました:", outPath, `(${single.length} bytes)`);
