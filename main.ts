// png-squeeze: lossless PNG re-encoder. Decodes each 1280x720 RGBA screenshot, then tries
// several colour-type reductions (palette / grey / grey+alpha / RGB / RGBA) and, per row, several
// filter strategies (fixed Paeth, Sub, Up, and per-row entropy-adaptive over all five filters),
// deflates each candidate with zlib level 9 and keeps the smallest valid PNG. Deterministic:
// no clock, no environment, no randomness — two runs write identical bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

// CRC-32 (ISO 3309), as PNG uses it.
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b, s = 0, e = b.length) {
  let c = -1;
  for (let i = s; i < e; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [ty, d] of chunks) {
    v.setUint32(at, d.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = ty.charCodeAt(i);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}

function ihdr(w, h, ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  d[8] = 8;
  d[9] = ct;
  return d;
}

// Decode a stored (colour type 6, unfiltered) PNG into RGBA bytes. Handles any filter byte.
function decode(buf) {
  let off = 8, w = 0, h = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const ty = buf.toString('ascii', off + 4, off + 8);
    if (ty === 'IHDR') { w = buf.readUInt32BE(off + 8); h = buf.readUInt32BE(off + 12); }
    else if (ty === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bw = w * 4;
  const rgba = Buffer.alloc(w * h * 4);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + bw);
    p += bw;
    const dst = rgba.subarray(y * bw, (y + 1) * bw);
    const up = y ? rgba.subarray((y - 1) * bw, y * bw) : null;
    for (let x = 0; x < bw; x++) {
      const a = x >= 4 ? dst[x - 4] : 0;
      const b = up ? up[x] : 0;
      const c = x >= 4 && up ? up[x - 4] : 0;
      let v = row[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pa = a + b - c;
        const paa = Math.abs(pa - a), pab = Math.abs(pa - b), pac = Math.abs(pa - c);
        v += paa <= pab && paa <= pac ? a : pab <= pac ? b : c;
      }
      dst[x] = v & 255;
    }
  }
  return { rgba, w, h };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Filter one row with filter f into out (length bw).
function filterRow(src, up, bpp, f, out) {
  for (let x = 0; x < src.length; x++) {
    const a = x >= bpp ? src[x - bpp] : 0;
    const b = up ? up[x] : 0;
    const c = x >= bpp && up ? up[x - bpp] : 0;
    let v;
    if (f === 0) v = src[x];
    else if (f === 1) v = src[x] - a;
    else if (f === 2) v = src[x] - b;
    else if (f === 3) v = src[x] - ((a + b) >> 1);
    else v = src[x] - paeth(a, b, c);
    out[x] = v & 255;
  }
}

// Entropy estimate of a filtered row: sum f*log2(n/f) over byte values.
function rowEntropy(row) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let s = 0;
  for (let i = 0; i < 256; i++) {
    if (hist[i]) s += hist[i] * Math.log2(row.length / hist[i]);
  }
  return s;
}

// Filter every row of px (bpp bytes per pixel) with the given mode:
// 4 = Paeth, 1 = Sub, 2 = Up, -1 = per-row entropy-adaptive over all five filters.
function filterImage(px, w, h, bpp, mode) {
  const bw = w * bpp;
  const out = new Uint8Array((bw + 1) * h);
  let op = 0;
  if (mode >= 0) {
    const tmp = new Uint8Array(bw);
    for (let y = 0; y < h; y++) {
      const src = px.subarray(y * bw, (y + 1) * bw);
      const up = y ? px.subarray((y - 1) * bw, y * bw) : null;
      out[op++] = mode;
      filterRow(src, up, bpp, mode, tmp);
      out.set(tmp, op);
      op += bw;
    }
    return out;
  }
  const tmps = [new Uint8Array(bw), new Uint8Array(bw), new Uint8Array(bw), new Uint8Array(bw), new Uint8Array(bw)];
  for (let y = 0; y < h; y++) {
    const src = px.subarray(y * bw, (y + 1) * bw);
    const up = y ? px.subarray((y - 1) * bw, y * bw) : null;
    let best = 0, bestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRow(src, up, bpp, f, tmps[f]);
      const c = rowEntropy(tmps[f]);
      if (c < bestCost) { bestCost = c; best = f; }
    }
    out[op++] = best;
    out.set(tmps[best], op);
    op += bw;
  }
  return out;
}

// Build the smallest PNG for one decoded image. Returns the file bytes.
function encode(rgba, w, h) {
  const n = w * h;
  // One pass: distinct colours (cap 257), grey?, opaque?
  const seen = new Map();
  let grey = true, opaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (seen.size <= 256) {
      const k = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(k)) seen.set(k, seen.size);
    }
  }
  const reps = [];
  // RGBA always.
  reps.push({ px: rgba, bpp: 4, ct: 6, plte: null, trns: null });
  if (opaque) {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2];
    }
    reps.push({ px: rgb, bpp: 3, ct: 2, plte: null, trns: null });
  }
  if (grey && opaque) {
    const g = new Uint8Array(n);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j++) g[j] = rgba[i];
    reps.push({ px: g, bpp: 1, ct: 0, plte: null, trns: null });
  }
  if (grey && !opaque) {
    const ga = new Uint8Array(n * 2);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 2) {
      ga[j] = rgba[i]; ga[j + 1] = rgba[i + 3];
    }
    reps.push({ px: ga, bpp: 2, ct: 4, plte: null, trns: null });
  }
  if (!grey && seen.size <= 256) {
    const pal = [];
    for (const k of seen.keys()) {
      pal.push([(k >>> 24) & 255, (k >>> 16) & 255, (k >>> 8) & 255, k & 255]);
    }
    const idx = new Uint8Array(n);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
      idx[j] = seen.get((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]);
    }
    const plte = new Uint8Array(pal.length * 3);
    for (let e = 0; e < pal.length; e++) {
      plte[e * 3] = pal[e][0]; plte[e * 3 + 1] = pal[e][1]; plte[e * 3 + 2] = pal[e][2];
    }
    let trns = null;
    let last = -1;
    for (let e = 0; e < pal.length; e++) if (pal[e][3] !== 255) last = e;
    if (last >= 0) {
      trns = new Uint8Array(last + 1);
      for (let e = 0; e <= last; e++) trns[e] = pal[e][3];
    }
    reps.push({ px: idx, bpp: 1, ct: 3, plte, trns });
  }

  const modes = [4, 1, 2, -1]; // Paeth, Sub, Up, entropy-adaptive
  let best = null;
  for (const rep of reps) {
    for (const mode of modes) {
      const filtered = filterImage(rep.px, w, h, rep.bpp, mode);
      const comp = deflateSync(filtered, { level: 9, strategy: 0 });
      const overhead = 8 + 25 + 12 + 12 + (rep.plte ? 12 + rep.plte.length : 0) + (rep.trns ? 12 + rep.trns.length : 0);
      const total = overhead + comp.length;
      if (best === null || total < best.total) {
        best = { total, comp, rep };
      }
    }
  }
  const chunks = [['IHDR', ihdr(w, h, best.rep.ct)]];
  if (best.rep.plte) chunks.push(['PLTE', best.rep.plte]);
  if (best.rep.trns) chunks.push(['tRNS', best.rep.trns]);
  chunks.push(['IDAT', new Uint8Array(best.comp)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(I).sort()) {
  const { rgba, w, h } = decode(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba, w, h));
}
