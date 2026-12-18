// Draws the home-screen icon (a towel rail with its lower rungs warm) as PNGs in public/.
// Run once: node make-icons.mjs
import fs from "fs";
import zlib from "zlib";

const BG = [0x26, 0x38, 0x40], POST = [0x9f, 0xb0, 0xb8], WARM = [0xef, 0x8f, 0x1f];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size) {
  const px = Buffer.alloc(size * size * 3);
  const fill = (x0, y0, w, h, rgb) => {
    for (let y = Math.round(y0 * size); y < Math.round((y0 + h) * size); y++)
      for (let x = Math.round(x0 * size); x < Math.round((x0 + w) * size); x++) px.set(rgb, (y * size + x) * 3);
  };
  fill(0, 0, 1, 1, BG);
  // Keep the drawing inside the central "safe zone" so Android's icon mask never clips it.
  fill(0.30, 0.20, 0.06, 0.60, POST);
  fill(0.64, 0.20, 0.06, 0.60, POST);
  const rungs = 5;
  for (let i = 0; i < rungs; i++) {
    const y = 0.72 - i * 0.12;
    fill(0.36, y, 0.28, 0.045, i < 3 ? WARM : POST);
  }
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) px.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
for (const size of [192, 512]) fs.writeFileSync(new URL(`./public/icon-${size}.png`, import.meta.url), png(size));
console.log("wrote public/icon-192.png and public/icon-512.png");
