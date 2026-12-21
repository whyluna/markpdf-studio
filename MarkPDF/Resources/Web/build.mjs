import { build } from "esbuild";
import { copyFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// A portable export cannot depend on file:///Applications/... or installed fonts.
const sheet = createRequire(import.meta.url).resolve("katex/dist/katex.min.css");
const exportCSS = readFileSync(sheet, "utf8").replace(/src:url\(["']?([^"')]+\.woff2)["']?\)[^}]+/g, (_, path) =>
  'src:url("data:font/woff2;base64,' + readFileSync(join(dirname(sheet), path)).toString("base64") + '") format("woff2")'
);

// Ship one variable font for the WebKit renderer and the native AI transcript.
// Include the OFL in exported HTML too, so a shared page remains self-contained.
const fontDir = dirname(createRequire(import.meta.url).resolve("@fontsource-variable/jetbrains-mono/package.json"));
const codeFont = join(fontDir, "files/jetbrains-mono-latin-wght-normal.woff2");
const license = readFileSync(join(fontDir, "LICENSE"), "utf8");
const codeCSS = "/* " + license + " */\n" +
  '@font-face{font-family:"MarkPDF Mono";font-style:normal;font-weight:100 800;font-display:swap;' +
  'src:url("data:font/woff2;base64,' + readFileSync(codeFont).toString("base64") + '") format("woff2")}';

const shared = {
  bundle: true,
  minify: true,
  format: "iife",
  target: "safari16",
  logLevel: "info",
  // KaTeX 字体：file loader 复制到 dist/ 并在 editor.css 中改写 url()
  loader: {
    ".woff": "file",
    ".woff2": "file",
    ".ttf": "file",
  },
};

await build({
  ...shared,
  entryPoints: ["src/main.js"],
  define: { __KATEX_EXPORT_CSS__: JSON.stringify(exportCSS), __CODE_FONT_CSS__: JSON.stringify(codeCSS) },
  outfile: "dist/editor.js",
});

// Mermaid 独立产物（P1-4 懒加载）：```mermaid 块首次出现时才注入加载，不拖慢启动
await build({
  ...shared,
  entryPoints: ["src/mermaid-entry.js"],
  outfile: "dist/mermaid-render.js",
});

await build({
  ...shared,
  entryPoints: ["src/image-window.js", "src/sheet.js"],
  outdir: "dist",
});
copyFileSync("src/image-window.html", "dist/image-window.html");
copyFileSync("src/sheet.html", "dist/sheet.html");
for (const pkg of ["@e965/xlsx","fflate","lossless-json","hyparquet","hyparquet-compressors","fzstd"]) {
  copyFileSync("node_modules/"+pkg+"/LICENSE"+(pkg==="lossless-json"?".md":""),"dist/"+pkg.split("/").at(-1)+"-LICENSE.txt");
}

copyFileSync("src/print.js", "dist/print.js");
copyFileSync(codeFont, "dist/JetBrainsMono.woff2");
copyFileSync(join(fontDir, "LICENSE"), "dist/JetBrainsMono-OFL.txt");
