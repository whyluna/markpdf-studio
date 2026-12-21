// Run with Node and sharp. See README for the isolated build command.
const { readFileSync } = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");

const catalog = path.resolve(__dirname, "../../MarkPDF/Assets.xcassets/AppIcon.appiconset");
const { images } = JSON.parse(readFileSync(path.join(catalog, "Contents.json"), "utf8"));

async function build() {
  const sizes = new Map();
  for (const { filename, scale, size } of images) {
    const pixels = parseInt(scale, 10) * parseInt(size, 10);
    if (sizes.has(filename) && sizes.get(filename) !== pixels) throw Error("Conflicting icon sizes");
    sizes.set(filename, pixels);
  }
  for (const variant of ["figfold", "figfold-small"]) {
    const master = await sharp(path.join(__dirname, variant + ".svg"), { density: 144 }).png().toBuffer();
    for (const [filename, size] of sizes) {
      if ((size <= 32) !== (variant === "figfold-small")) continue;
      await sharp(master)
        .resize(size, size, { kernel: sharp.kernel.lanczos3 })
        .png({ compressionLevel: 9 })
        .toFile(path.join(catalog, filename));
    }
  }
}

build().catch(error => { console.error(error); process.exitCode = 1; });
