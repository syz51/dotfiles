// Zero-dependency PNG decoder/encoder and labeled filmstrip compositor for multi-step
// journeys. Uses Node's built-in zlib so it runs fast in both real Playwright runs and
// offline unit tests without extra packages.
import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Precomputed CRC32 table for PNG chunks.
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Decodes an 8-bit non-interlaced PNG buffer (grayscale, RGB, palette, gray+alpha, RGBA)
// into { width, height, data: Uint8Array (RGBA) }.
export function decodePng(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG))
    throw new Error("Invalid PNG signature");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  let trns = null;
  const idats = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0)
        throw new Error(`Unsupported PNG format (depth=${bitDepth}, interlace=${data[12]})`);
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`Unsupported PNG colorType ${colorType}`);
  const bpp = channels;
  const stride = width * bpp;
  const inflated = inflateSync(Buffer.concat(idats));
  const raw = new Uint8Array(height * stride);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[inPos++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const byte = inflated[inPos++];
      const a = x >= bpp ? raw[rowStart + x - bpp] : 0;
      const b = y > 0 ? raw[rowStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? raw[rowStart - stride + x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paeth(a, b, c)) & 0xff;
      raw[rowStart + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const out = i * 4;
    if (colorType === 6) {
      rgba[out] = raw[out];
      rgba[out + 1] = raw[out + 1];
      rgba[out + 2] = raw[out + 2];
      rgba[out + 3] = raw[out + 3];
    } else if (colorType === 2) {
      const s = i * 3;
      rgba[out] = raw[s];
      rgba[out + 1] = raw[s + 1];
      rgba[out + 2] = raw[s + 2];
      rgba[out + 3] = 255;
    } else if (colorType === 0) {
      const g = raw[i];
      rgba[out] = rgba[out + 1] = rgba[out + 2] = g;
      rgba[out + 3] = 255;
    } else if (colorType === 4) {
      const s = i * 2;
      rgba[out] = rgba[out + 1] = rgba[out + 2] = raw[s];
      rgba[out + 3] = raw[s + 1];
    } else if (colorType === 3) {
      const idx = raw[i];
      rgba[out] = palette ? palette[idx * 3] : 0;
      rgba[out + 1] = palette ? palette[idx * 3 + 1] : 0;
      rgba[out + 2] = palette ? palette[idx * 3 + 2] : 0;
      rgba[out + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, data: rgba };
}

// Encodes { width, height, data: Uint8Array (RGBA) } into a standard 8-bit RGBA PNG Buffer.
export function encodePng({ width, height, data }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0; // filter: None
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (1 + stride) + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([PNG_SIG, makeChunk("IHDR", ihdr), makeChunk("IDAT", compressed), makeChunk("IEND", Buffer.alloc(0))]);
}

// Minimal 3x5 pixel bitmap glyphs for crisp step-index badges ("1", "2", ... "9", "0", ".", ":").
const GLYPHS = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "001", "010", "010"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
  S: ["111", "100", "111", "001", "111"],
  T: ["111", "010", "010", "010", "010"],
  E: ["111", "100", "110", "100", "111"],
  P: ["111", "101", "111", "100", "100"],
  " ": ["000", "000", "000", "000", "000"],
};

function drawText(rgba, width, height, text, x0, y0, scale, color) {
  let cx = x0;
  for (const ch of text.toUpperCase()) {
    const g = GLYPHS[ch];
    if (!g) {
      cx += 4 * scale;
      continue;
    }
    for (let gy = 0; gy < g.length; gy++) {
      for (let gx = 0; gx < g[gy].length; gx++) {
        if (g[gy][gx] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const px = cx + gx * scale + sx;
            const py = y0 + gy * scale + sy;
            if (px < 0 || py < 0 || px >= width || py >= height) continue;
            const idx = (py * width + px) * 4;
            rgba[idx] = color[0];
            rgba[idx + 1] = color[1];
            rgba[idx + 2] = color[2];
            rgba[idx + 3] = 255;
          }
        }
      }
    }
    cx += 4 * scale;
  }
}

function fillRect(rgba, width, height, x0, y0, w, h, color) {
  const xEnd = Math.min(width, x0 + w);
  const yEnd = Math.min(height, y0 + h);
  for (let y = Math.max(0, y0); y < yEnd; y++) {
    for (let x = Math.max(0, x0); x < xEnd; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = color[0];
      rgba[idx + 1] = color[1];
      rgba[idx + 2] = color[2];
      rgba[idx + 3] = 255;
    }
  }
}

// Composites multiple step PNG files into a single clean filmstrip PNG with step header bars.
// Panels up to 3 sit in one horizontal row; 4+ wrap into a balanced grid (max 3 columns).
export function compositeFilmstrip(stepFiles, outFile) {
  if (!stepFiles.length) throw new Error("compositeFilmstrip requires at least one step PNG");
  const panels = stepFiles.map((file) => decodePng(readFileSync(file)));
  const cols = panels.length <= 3 ? panels.length : Math.min(3, Math.ceil(Math.sqrt(panels.length)));
  const rows = Math.ceil(panels.length / cols);
  const cellW = Math.max(...panels.map((p) => p.width));
  const cellH = Math.max(...panels.map((p) => p.height));
  const headerH = cellW >= 120 ? 24 : 0;
  const gap = cellW >= 120 ? 12 : 2;
  const pad = cellW >= 120 ? 12 : 2;

  const totalW = pad * 2 + cols * cellW + (cols - 1) * gap;
  const totalH = pad * 2 + rows * (headerH + cellH) + (rows - 1) * gap;
  const data = new Uint8Array(totalW * totalH * 4);

  // Neutral dark slate frame so both light and dark UIs have crisp edges.
  fillRect(data, totalW, totalH, 0, 0, totalW, totalH, [24, 24, 27]);

  panels.forEach((panel, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const ox = pad + col * (cellW + gap);
    const oy = pad + row * (headerH + cellH + gap);

    if (headerH > 0) {
      fillRect(data, totalW, totalH, ox, oy, cellW, headerH, [39, 39, 42]);
      drawText(data, totalW, totalH, `STEP ${index + 1}`, ox + 8, oy + 7, 2, [244, 244, 245]);
    }
    const py0 = oy + headerH;
    for (let y = 0; y < panel.height; y++) {
      const dst = ((py0 + y) * totalW + ox) * 4;
      const src = y * panel.width * 4;
      data.set(panel.data.subarray(src, src + panel.width * 4), dst);
    }
  });

  const png = encodePng({ width: totalW, height: totalH, data });
  writeFileSync(outFile, png);
  return { file: outFile, width: totalW, height: totalH, panels: panels.length };
}
