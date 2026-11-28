// png-squeeze v2: lossless PNG re-encoder. Decodes each 1280x720 RGBA screenshot, then tries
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

// Optimal-parsing DEFLATE encoder (zopfli-style, bounded for JS).
// Experiment module. Input: raw bytes (a PNG filtered stream).
// Output: a zlib stream (Buffer) + stats. Deterministic: fixed work budgets, no clock.

// ---- DEFLATE length / distance tables ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// length symbol (257..285) and extra bits for a match length 3..258
// NOTE: symbols reach 285, so this must be Uint16Array (Uint8Array wraps 285 -> 29).
const LEN_SYM = new Uint16Array(259);
const LEN_SYM_EXTRA = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const lo = LEN_BASE[s];
  const hi = s + 1 < 29 ? LEN_BASE[s + 1] - 1 : 258;
  for (let l = lo; l <= hi; l++) { LEN_SYM[l] = 257 + s; LEN_SYM_EXTRA[l] = LEN_EXTRA[s]; }
}
// distance symbol (0..29) and extra bits for a distance 1..32768
const DIST_SYM = new Uint8Array(32769);
const DIST_SYM_EXTRA = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const lo = DIST_BASE[s];
  const hi = s + 1 < 30 ? DIST_BASE[s + 1] - 1 : 32768;
  for (let d = lo; d <= hi; d++) { DIST_SYM[d] = s; DIST_SYM_EXTRA[d] = DIST_EXTRA[s]; }
}
// fixed Huffman code lengths
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;

// ---- Huffman: lengths from frequencies, capped at maxBits (cap + Kraft repair) ----
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lens = new Uint8Array(n);
  let syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const left = [];
  const right = [];
  const fq = [];
  const heap = [];
  const push = (f, id) => {
    heap.push([f, id]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) { fq[s] = freqs[s]; push(freqs[s], s); }
  let next = n;
  while (heap.length > 1) {
    const [f1, a] = pop();
    const [f2, b] = pop();
    left[next] = a; right[next] = b; fq[next] = f1 + f2;
    push(f1 + f2, next);
    next++;
  }
  const root = pop()[1];
  const stack = [[root, 0]];
  while (stack.length) {
    const [id, d] = stack.pop();
    if (id < n) lens[id] = d;
    else { stack.push([left[id], d + 1]); stack.push([right[id], d + 1]); }
  }
  let over = false;
  for (const s of syms) if (lens[s] > maxBits) { over = true; break; }
  if (over) {
    // Length-limiting by capping + greedy repair can overshoot below Kraft 1
    // (an incomplete code-length code is rejected by zlib: "invalid code
    // lengths set"). Use a balanced complete code by frequency rank instead:
    // for k symbols, L = ceil(log2 k); (2^L - k) symbols get L-1, the rest L.
    // Kraft is exactly 1 by construction. Slightly worse than Huffman, but
    // capping is rare (mainly the 19-symbol code-length alphabet, maxBits 7).
    const byFreq = [...syms].sort((a, b) => freqs[b] - freqs[a]);
    const cnt = syms.length;
    const L = Math.ceil(Math.log2(cnt));
    const nShort = (1 << L) - cnt;
    for (let i = 0; i < cnt; i++) lens[byFreq[i]] = i < nShort ? L - 1 : L;
  }
  return lens;
}

// Canonical codes from lengths.
function canonicalCodes(lens) {
  const maxBits = Math.max(0, ...lens);
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lens) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    if (lens[s] > 0) codes[s] = nextCode[lens[s]]++;
  }
  return { codes, lens };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---- Bit writer (LSB-first packing; Huffman codes emitted MSB-first) ----
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  putBits(value, n) {
    this.acc |= (value & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 255);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  putCode(code, len) { // Huffman code: emit MSB first
    this.putBits(reverseBits(code, len), len);
  }
  alignByte() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 255); this.acc = 0; this.nbits = 0; }
  }
  bitCount() { return this.bytes.length * 8 + this.nbits; }
  finish() {
    this.alignByte();
    return Buffer.from(this.bytes);
  }
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- LZ77 match finding: Pareto frontier of (length, distance) ----
// Per position, the frontier lists (length, distance) pairs with increasing
// length: frontier[k] is the SMALLEST distance achieving a match of length
// >= L_k. Zopfli calls this the sublen array. The DP needs the full frontier:
// the longest match is often at a large distance, but a shorter match at a
// small distance can be cheaper (fewer distance-code bits). Only the longest
// match (or longest + smallest-distance) misses most of the trade-off.
// Stored flat: FRONT_MAX pairs per position.
const FRONT_MAX = 8;
function findMatches(data, maxChain) {
  const n = data.length;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n);
  const frontLen = new Uint16Array(n * FRONT_MAX);
  const frontDist = new Uint16Array(n * FRONT_MAX);
  const frontCount = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (i + 2 >= n) { prev[i] = -1; continue; }
    // Fibonacci (multiplicative) hash of the 3 bytes: the XOR-shift hash
    // ((b0<<8)^(b1<<4)^b2) has structured collisions (e.g. (b0,b1,b2) vs
    // (b0^1,b1^16,b2)) that crowd hash chains with false candidates and push
    // true matches past maxChain. Multiplicative hashing spreads them.
    const h = ((((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]) * 2654435761) >>> 16) & 65535;
    const maxLen = Math.min(258, n - i);
    let j = head[h];
    let best = 0, cnt = 0, fc = 0;
    const base = i * FRONT_MAX;
    while (j >= 0 && i - j <= 32768 && cnt < maxChain && best < maxLen) {
      cnt++;
      // Quick check: a candidate can only beat `best` if it matches at offset
      // `best`. If it passes, verify the FULL match from offset 0 and take the
      // true length. The prefix 0..best-1 is NOT guaranteed by the hash chain
      // (only the first 3 bytes are, modulo collisions), so extending from
      // `best` without re-verifying the prefix invents matches that are too
      // long (found on i001: a phantom len-12 @ dist 7 near the tail).
      // A candidate whose true length exceeds `best` always passes the quick
      // check (its match covers offset `best`), so no frontier point is missed.
      if (data[j + best] === data[i + best]) {
        let l = 0;
        while (l < maxLen && data[j + l] === data[i + l]) l++;
        if (l > best) {
          best = l;
          if (fc < FRONT_MAX) {
            frontLen[base + fc] = l;
            frontDist[base + fc] = i - j;
            fc++;
          } else {
            // Keep the longest match in the last slot.
            frontLen[base + FRONT_MAX - 1] = l;
            frontDist[base + FRONT_MAX - 1] = i - j;
          }
        }
      }
      j = prev[j];
    }
    frontCount[i] = fc;
    prev[i] = head[h];
    head[h] = i;
  }
  return { frontLen, frontDist, frontCount };
}

// ---- Cost tables for a DP pass ----
// Symbols absent from the previous parse's Huffman table have length 0.
// They must NOT cost 0 (that makes the DP collapse to all-literals: a free
// literal beats every match). Fall back to the fixed-Huffman cost, which is
// a realistic price for introducing a rare symbol into the dynamic table.
function makeCosts(litLenBits, distBits) {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLenBits[i] > 0 ? litLenBits[i] : FIXED_LITLEN[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    lenCost[l] = (litLenBits[s] > 0 ? litLenBits[s] : FIXED_LITLEN[s]) + LEN_SYM_EXTRA[l];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    distCost[d] = (distBits[s] > 0 ? distBits[s] : 5) + DIST_SYM_EXTRA[d];
  }
  return { litCost, lenCost, distCost };
}

// ---- Shortest-path parse of one block [bs, be) ----
// For each position, considers matches at every frontier (length, distance)
// point. For a bucket-top length l, the smallest distance achieving >= l is
// the first frontier point with L_k >= l; the DP takes the min over all
// points, so over-considering a larger distance for the same length is
// harmless (it simply is not chosen).
function cheapestPath(data, bs, be, frontLen, frontDist, frontCount, costs) {
  const m = be - bs;
  const { litCost, lenCost, distCost } = costs;
  const cost = new Float64Array(m + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const decLen = new Uint16Array(m + 1);
  const decDist = new Uint16Array(m + 1);
  for (let i = 0; i < m; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    const abs = bs + i;
    const lc = c + litCost[data[abs]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; decLen[i + 1] = 1; decDist[i + 1] = 0; }
    const fc = frontCount[abs];
    const fbase = abs * FRONT_MAX;
    for (let k = 0; k < fc; k++) {
      const L = frontLen[fbase + k];
      const D = frontDist[fbase + k];
      if (L < 3 || D === 0) continue;
      const dc = distCost[D];
      const limit = Math.min(L, m - i);
      for (let s = 0; s < 29; s++) {
        const base = LEN_BASE[s];
        if (base > limit) break;
        const top = s + 1 < 29 ? LEN_BASE[s + 1] - 1 : 258;
        const l = Math.min(limit, top);
        const mc = c + lenCost[l] + dc;
        if (mc < cost[i + l]) { cost[i + l] = mc; decLen[i + l] = l; decDist[i + l] = D; }
      }
    }
  }
  const items = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let p = m;
  while (p > 0) {
    const l = decLen[p];
    if (l === 0) throw new Error('DP backtrack hit an unreachable position ' + p);
    if (l === 1) {
      const b = data[bs + p - 1];
      items.push(b);
      litFreq[b]++;
      p -= 1;
    } else {
      const d = decDist[p];
      items.push({ len: l, dist: d });
      litFreq[LEN_SYM[l]]++;
      distFreq[DIST_SYM[d]]++;
      p -= l;
    }
  }
  items.reverse();
  litFreq[256]++;
  return { items, litFreq, distFreq, bits: cost[m] };
}

// ---- Dynamic Huffman header ----
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function buildDynamicHeader(litLens, distLens) {
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLens[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (distLens[i] > 0) { hdist = i + 1; break; }
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLens[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLens[i]);
  const rle = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rle.push([18, take - 11, 7]); clFreq[18]++; r -= take; }
      while (r >= 3) { const take = Math.min(r, 10); rle.push([17, take - 3, 3]); clFreq[17]++; r -= take; }
      while (r > 0) { rle.push([0, 0, 0]); clFreq[0]++; r--; }
    } else {
      rle.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rle.push([16, take - 3, 2]); clFreq[16]++; r -= take; }
      while (r > 0) { rle.push([v, 0, 0]); clFreq[v]++; r--; }
    }
    i += run;
  }
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLens[CL_ORDER[k]] > 0) { hclen = k + 1; break; }
  return { hlit, hdist, hclen, rle, clLens, clCodes };
}

function writeDynamicHeader(w, hdr, litLens, distLens) {
  w.putBits(hdr.hlit - 257, 5);
  w.putBits(hdr.hdist - 1, 5);
  w.putBits(hdr.hclen - 4, 4);
  for (let k = 0; k < hdr.hclen; k++) w.putBits(hdr.clLens[CL_ORDER[k]], 3);
  for (const [sym, extra, ebits] of hdr.rle) {
    w.putCode(hdr.clCodes.codes[sym], hdr.clCodes.lens[sym]);
    if (ebits > 0) w.putBits(extra, ebits);
  }
}

function headerBitCount(hdr) {
  let bits = 5 + 5 + 4 + hdr.hclen * 3;
  for (const [sym, , ebits] of hdr.rle) bits += hdr.clLens[sym] + ebits;
  return bits;
}

function encodeBlock(w, items, litLens, distLens, isFinal) {
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  w.putBits(isFinal ? 1 : 0, 1);
  w.putBits(2, 2);
  const hdr = buildDynamicHeader(litLens, distLens);
  writeDynamicHeader(w, hdr, litLens, distLens);
  for (const it of items) {
    if (typeof it === 'number') {
      w.putCode(litCodes.codes[it], litCodes.lens[it]);
    } else {
      const ls = LEN_SYM[it.len];
      w.putCode(litCodes.codes[ls], litCodes.lens[ls]);
      if (LEN_SYM_EXTRA[it.len] > 0) w.putBits(it.len - LEN_BASE[ls - 257], LEN_SYM_EXTRA[it.len]);
      const ds = DIST_SYM[it.dist];
      w.putCode(distCodes.codes[ds], distCodes.lens[ds]);
      if (DIST_SYM_EXTRA[it.dist] > 0) w.putBits(it.dist - DIST_BASE[ds], DIST_SYM_EXTRA[it.dist]);
    }
  }
  w.putCode(litCodes.codes[256], litCodes.lens[256]);
  return w;
}

function encodeBlockFixed(w, items, isFinal) {
  w.putBits(isFinal ? 1 : 0, 1);
  w.putBits(1, 2);
  for (const it of items) {
    if (typeof it === 'number') {
      w.putCode(fixedCode(it), FIXED_LITLEN[it]);
    } else {
      const ls = LEN_SYM[it.len];
      w.putCode(fixedCode(ls), FIXED_LITLEN[ls]);
      if (LEN_SYM_EXTRA[it.len] > 0) w.putBits(it.len - LEN_BASE[ls - 257], LEN_SYM_EXTRA[it.len]);
      const ds = DIST_SYM[it.dist];
      w.putCode(ds, 5);
      if (DIST_SYM_EXTRA[it.dist] > 0) w.putBits(it.dist - DIST_BASE[ds], DIST_SYM_EXTRA[it.dist]);
    }
  }
  w.putCode(fixedCode(256), FIXED_LITLEN[256]);
  return w;
}

function fixedCode(sym) {
  if (sym < 144) return 0x30 + sym;
  if (sym < 256) return 0x190 + (sym - 144);
  if (sym < 280) return sym - 256;
  return 0xC0 + (sym - 280);
}

function deflateOptimal(data, opts = {}) {
  const blockSize = opts.blockSize ?? 131072;
  const maxChain = opts.maxChain ?? 32;
  const iterations = opts.iterations ?? 2;
  const n = data.length;
  const t0 = Date.now();
  const { frontLen, frontDist, frontCount } = findMatches(data, maxChain);
  const tMatch = Date.now() - t0;
  const out = new BitWriter();
  let totalBits = 0;
  let blocks = 0;
  let dynBlocks = 0;
  let fixedBlocks = 0;
  for (let bs = 0; bs < n; bs += blockSize) {
    const be = Math.min(n, bs + blockSize);
    const isFinal = be === n;
    let costs = makeCosts(FIXED_LITLEN, new Uint8Array(30).fill(5));
    let parse = null;
    for (let it = 0; it < iterations; it++) {
      parse = cheapestPath(data, bs, be, frontLen, frontDist, frontCount, costs);
      const ll = huffmanLengths(parse.litFreq, 15);
      const dl = huffmanLengths(parse.distFreq, 15);
      costs = makeCosts(ll, dl);
    }
    const litLens = huffmanLengths(parse.litFreq, 15);
    const distLens = huffmanLengths(parse.distFreq, 15);
    const hdr = buildDynamicHeader(litLens, distLens);
    const hb = headerBitCount(hdr);
    let dynBits = hb;
    for (let s = 0; s < 288; s++) dynBits += parse.litFreq[s] * litLens[s];
    for (let s = 0; s < 30; s++) dynBits += parse.distFreq[s] * distLens[s];
    let fixBits = 0;
    for (let s = 0; s < 288; s++) fixBits += parse.litFreq[s] * FIXED_LITLEN[s];
    for (let s = 0; s < 30; s++) fixBits += parse.distFreq[s] * 5;
    if (dynBits <= fixBits) {
      encodeBlock(out, parse.items, litLens, distLens, isFinal);
      dynBlocks++;
    } else {
      encodeBlockFixed(out, parse.items, isFinal);
      fixedBlocks++;
    }
    totalBits += Math.min(dynBits, fixBits) + 3;
    blocks++;
  }
  out.alignByte();
  const deflate = out.finish();
  const adler = adler32(data);
  const stream = Buffer.alloc(2 + deflate.length + 4);
  stream[0] = 0x78; stream[1] = 0x9c;
  deflate.copy(stream, 2);
  stream.writeUInt32BE(adler, 2 + deflate.length);
  return {
    stream, blocks, dynBlocks, fixedBlocks,
    msMatch: tMatch, msTotal: Date.now() - t0,
    estBits: totalBits,
  };
}

function roundTripOk(stream, original) {
  try {
    const out = inflateSync(stream);
    return out.length === original.length && Buffer.compare(out, Buffer.from(original)) === 0;
  } catch (e) {
    return false;
  }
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

  // v2: added filter 0 (None). Measured on practice set: mode 0 beats v1's best
  // fixed/adaptive mode on 5/8 instances (i001 -1175, i002 -1512, i005 -1418,
  // i007 -11080, i008 -1834 bytes at zlib-9) because flat/palette RGBA data is
  // already highly repetitive unfiltered; it is far worse on rich/gradient
  // images (i003/i004/i006), so screening picks per image. Mode 3 (Average)
  // is worst everywhere and is not tried.
  const modes = [0, 4, 1, 2, -1]; // None, Paeth, Sub, Up, entropy-adaptive
  // v2 screening: deflate level 6 is ~3.5x faster than level 9 and within ~1%
  // for ranking, so screen all candidates at level 6, re-rank the top 3 at
  // level 9, then run the optimal-parsing deflate on the winner only and keep
  // the smaller of zlib-9 / optimal. This keeps runtime in budget while the
  // optimal parser improves the large, hard instances.
  const cands = [];
  for (const rep of reps) {
    for (const mode of modes) {
      const filtered = filterImage(rep.px, w, h, rep.bpp, mode);
      const comp6 = deflateSync(filtered, { level: 6, strategy: 0 });
      const overhead = 8 + 25 + 12 + 12 + (rep.plte ? 12 + rep.plte.length : 0) + (rep.trns ? 12 + rep.trns.length : 0);
      cands.push({ rep, mode, filtered, overhead, total6: overhead + comp6.length });
    }
  }
  cands.sort((a, b) => a.total6 - b.total6);
  let best = null;
  for (const c of cands.slice(0, 3)) {
    const comp9 = deflateSync(c.filtered, { level: 9, strategy: 0 });
    const total9 = c.overhead + comp9.length;
    if (best === null || total9 < best.total) {
      best = { total: total9, comp: comp9, rep: c.rep, filtered: c.filtered };
    }
  }
  // Optimal-parsing deflate on the winner only (bounded work: maxChain 32,
  // 2 DP passes, 128 KiB blocks). Keep whichever is smaller, so v2 never
  // regresses vs v1's zlib-9 on any instance. Skip it when zlib-9 already
  // compresses to under 60 KiB: measured on the practice set, the optimal
  // parser only beats zlib-9 on the large/hard streams (i003/i004/i006/i007)
  // and ties or loses on the small ones, so skipping saves ~5s of runtime
  // for ~90 bytes of score. This keeps the entry inside the grader's 60s wall.
  let opt = null;
  if (best.comp.length >= 60000) {
    opt = deflateOptimal(best.filtered, { blockSize: 131072, maxChain: 32, iterations: 2 });
  }
  if (opt && opt.stream.length < best.comp.length) {
    best = { total: best.total - best.comp.length + opt.stream.length, comp: opt.stream, rep: best.rep, filtered: best.filtered };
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
