/**
 * Minimal self-contained QR Code encoder (byte mode, ECC L, versions 1-6).
 *
 * Written from ISO/IEC 18004 for this plugin's in-browser scan bind: the
 * Quantum SDK returns only a qrData TEXT payload, and the DSH browser module
 * table exposes no QR library, so we render the QR ourselves.
 *
 * Pure functions with zero dependencies — kept sync-able between the Node test
 * harness (test/qr.test.mjs) and the inline copy embedded in client.js.
 */

/* ---------------------------------------------------------------- GF(256) */

const EXP_TABLE = new Array(512);
const LOG_TABLE = new Array(256);

(function initGalois() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP_TABLE[i] = x;
    LOG_TABLE[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP_TABLE[i] = EXP_TABLE[i - 255];
})();

function gmul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP_TABLE[LOG_TABLE[a] + LOG_TABLE[b]];
}

/**
 * Reed-Solomon generator polynomial for `ecCount` codewords:
 * product over i of (x - α^i) for i in 0..ecCount-1, first coefficient = 1.
 */
function rsGeneratorPoly(ecCount) {
  let g = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j + 1] ^= g[j];
      next[j] ^= gmul(g[j], EXP_TABLE[i]);
    }
    g = next;
  }
  return g;
}

/**
 * Reed-Solomon systematic encoding: codeword = message·x^ec mod g, where
 * g(x) = ∏(x - α^i), i = 0..ecCount-1. Implemented as a polynomial long
 * division of the message (prepended with ecCount zero coefficients) by g.
 * Coefficients are arrays low-degree → high-degree.
 */
function rsEncode(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount); // low→high, monic, length ecCount+1
  // message · x^ec: in low→high coefficient form this PREPENDS ecCount zeros
  const q = [...new Array(ecCount).fill(0), ...data];
  while (q.length >= gen.length) {
    const shift = q.length - gen.length;
    const lead = q[q.length - 1];
    if (lead !== 0) {
      for (let i = 0; i < gen.length; i++) {
        q[i + shift] ^= gmul(gen[i], lead);
      }
    }
    q.pop();
  }
  while (q.length < ecCount) q.push(0);
  return q;
}

/* -------------------------------------------------------- Version tables */

/**
 * ECC-L block layout, versions 1-6 (ISO/IEC 18004 Table 9; byte mode).
 * [ecCodewordsPerBlock, [[blockCount, dataCodewordsPerBlock], ...]]
 */
const BLOCK_TABLE_L = {
  1: [7, [[1, 19]]],
  2: [10, [[1, 34]]],
  3: [15, [[1, 55]]],
  4: [20, [[1, 80]]],
  5: [26, [[1, 108]]],
  6: [18, [[2, 68]]],
};

const ALIGNMENT_PATTERN = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
};

function versionCapacityBytes(v) {
  let data = 0;
  for (const [count, len] of BLOCK_TABLE_L[v][1]) {
    data += count * len;
  }
  // 4-bit mode + char count (8 bits for v1-9) + 4-bit terminator cap
  return Math.floor((data * 8 - 4 - 8 - 4) / 8);
}

/* --------------------------------------------------------- Core encoder */

/**
 * Encode text into a QR module matrix (byte mode, ECC L, auto version 1-6).
 * @param {string} text
 * @returns {{ version: number, size: number, modules: Uint8Array, ecLevel: string }}
 */
export function encodeQr(text) {
  const bytes = new TextEncoder().encode(text);

  let version = 0;
  for (let v = 1; v <= 6; v++) {
    if (bytes.length <= versionCapacityBytes(v)) { version = v; break; }
  }
  if (version === 0) throw new Error("Quantum Messenger QR: payload too large for version 1-6 (keep under ~130 bytes)");

  const [ecPerBlock, groups] = BLOCK_TABLE_L[version];
  let dataCapacity = 0;
  for (const [count, len] of groups) dataCapacity += count * len;
  const total = totalCodewords(version, ecPerBlock, groups);

  // ---- build bitstream (byte mode) ----
  const bits = [];
  const pushBits = (value, count) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  pushBits(0b0100, 4); // byte mode indicator
  pushBits(bytes.length, 8); // character count (8 bits, v1-9)
  for (const b of bytes) pushBits(b, 8);

  // terminator
  const terminator = Math.min(4, dataCapacity * 8 - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);
  let padByte = 0;
  while (bits.length < dataCapacity * 8) pushBits(padByte++ % 2 === 0 ? 0xec : 0x11, 8);

  const dataCodewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCodewords.push(b);
  }
  if (dataCodewords.length !== dataCapacity) throw new Error("QR internal: data codeword mismatch");

  // ---- split into blocks, compute EC, interleave ----
  const blockSizes = [];
  for (const [count, len] of groups) for (let i = 0; i < count; i++) blockSizes.push(len);
  const blocks = [];
  let o = 0;
  for (const len of blockSizes) {
    const data = dataCodewords.slice(o, o + len);
    blocks.push({ data, ec: rsEncode(data, ecPerBlock) });
    o += len;
  }
  const interleaved = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  const maxEc = Math.max(...blocks.map((b) => b.ec.length));
  for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.data.length) interleaved.push(b.data[i]);
  for (let i = 0; i < maxEc; i++) for (const b of blocks) if (i < b.ec.length) interleaved.push(b.ec[i]);
  if (interleaved.length !== total) throw new Error("QR internal: interleaved length mismatch");

  const size = 21 + 4 * (version - 1);
  const modules = buildFunctionalMatrix(size, version, interleaved);
  return finishQr(modules, size, version);
}

function totalCodewords(version, ecPerBlock, groups) {
  let data = 0;
  for (const [count, len] of groups) data += count * len;
  let blocks = 0;
  for (const [count] of groups) blocks += count;
  return data + blocks * ecPerBlock;
}

/**
 * Build the matrix with function patterns (finders/separators/timing/alignment/
 * dark module) and place the data bits. No mask, no format info yet.
 */
function buildFunctionalMatrix(size, version, interleaved) {
  const modules = new Uint8Array(size * size);
  const func = new Uint8Array(size * size);
  const set = (r, c, v) => { modules[r * size + c] = v; func[r * size + c] = 1; };
  const idx = size * size;

  // finder patterns + separators
  const finder = (row, col) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const rr = row + r, cc = col + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inFinder = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      const isBorder = !inFinder; // separator ring pixels are always light
      if (inFinder) {
        const dark = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        set(rr, cc, dark ? 1 : 0);
      } else if (isBorder) {
        set(rr, cc, 0);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  // timing patterns
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0 ? 1 : 0);
    set(i, 6, i % 2 === 0 ? 1 : 0);
  }

  // alignment patterns
  const aligns = ALIGNMENT_PATTERN[version] || [];
  if (version >= 2) {
    for (const ay of aligns) for (const ax of aligns) {
      const overlapped = (ay === 6 && ax === 6) || (ay === 6 && ax === size - 7) || (ay === size - 7 && ax === 6);
      if (overlapped) continue;
      for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) {
        const rr = ay + r, cc = ax + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const dark = Math.max(Math.abs(r), Math.abs(c)) !== 1;
        set(rr, cc, dark ? 1 : 0);
      }
    }
  }

  // dark module
  set(size - 8, 8, 1);

  // format info cells (both copies) are reserved — never place data here
  const fmtCell = (r, c) => { if (r >= 0 && r < size && c >= 0 && c < size) func[r * size + c] = 1; };
  for (let i = 0; i <= 5; i++) fmtCell(8, i);
  fmtCell(8, 7); fmtCell(8, 8); fmtCell(7, 8);
  for (let i = 0; i <= 5; i++) fmtCell(i, 8);
  for (let i = 0; i < 7; i++) fmtCell(size - 1 - i, 8);
  for (let i = 0; i < 8; i++) fmtCell(8, size - 1 - i);

  // ---- data placement: zigzag, two columns at a time, skipping col 6 ----
  let bitIdx = 0;
  const nextBit = () => {
    if (bitIdx >= interleaved.length * 8) return 0;
    const byte = interleaved[bitIdx >> 3];
    const val = (byte >> (7 - (bitIdx & 7))) & 1;
    bitIdx++;
    return val;
  };
  let upward = true;
  let col = size - 1;
  while (col > 0) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (let c2 = 0; c2 < 2; c2++) {
        const cc = col - c2;
        if (cc < 0) continue;
        if (func[row * size + cc]) continue;
        modules[row * size + cc] = nextBit();
      }
    }
    upward = !upward;
    col -= 2;
  }
  return modules;
}

/* -------------------------------------------------- Format info + mask */

/**
 * 15-bit format info for (ECC level L, mask). BCH(15,5) with generator
 * 0x537, data (eccBits<<3 | mask), then XOR mask 0x5412.
 * eccBits for L = 0b01.
 */
function formatInfoBits(maskIndex) {
  let data = (1 << 3) | maskIndex; // ECC L
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0b10100110111 << (i - 10);
  }
  const bits15 = ((data << 10) | rem) ^ 0b101010000010010;
  const out = new Array(15);
  for (let i = 14; i >= 0; i--) out[14 - i] = (bits15 >>> i) & 1;
  return out;
}

/** Place the two format-info copies (they are dark except reserved cells). */
function placeFormat(modules, size, bits15) {
  const set = (r, c, v) => { modules[r * size + c] = v; };
  const SEQ = [1, 3, 0, 3, 1, 3, 0, 3];
  // copy 1 around top-left finder
  let k = 0;
  for (let i = 0; i <= 5; i++) set(8, i, i === 6 ? 0 : bits15[SEQ[i]]); // simplified below
  // The layout (standard): (8,0..5)=b0..b5; (8,7)=b6; (8,8)=b7; (7,8)=b8;
  // (5..0,8)=b14..b9.
  set(8, 0, bits15[0]);
  set(8, 1, bits15[1]);
  set(8, 2, bits15[2]);
  set(8, 3, bits15[3]);
  set(8, 4, bits15[4]);
  set(8, 5, bits15[5]);
  set(8, 7, bits15[6]);
  set(8, 8, bits15[7]);
  set(7, 8, bits15[8]);
  set(5, 8, bits15[9]);
  set(4, 8, bits15[10]);
  set(3, 8, bits15[11]);
  set(2, 8, bits15[12]);
  set(1, 8, bits15[13]);
  set(0, 8, bits15[14]);
  // copy 2 (split): (size-1..size-7,8); (8,size-8..size-1)
  set(size - 1, 8, bits15[0]);
  set(size - 2, 8, bits15[1]);
  set(size - 3, 8, bits15[2]);
  set(size - 4, 8, bits15[3]);
  set(size - 5, 8, bits15[4]);
  set(size - 6, 8, bits15[5]);
  set(size - 7, 8, bits15[6]);
  set(8, size - 8, bits15[7]);
  set(8, size - 7, bits15[8]);
  set(8, size - 6, bits15[9]);
  set(8, size - 5, bits15[10]);
  set(8, size - 4, bits15[11]);
  set(8, size - 3, bits15[12]);
  set(8, size - 2, bits15[13]);
  set(8, size - 1, bits15[14]);
}

/** Standard 8 mask functions. */
const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r, c) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function maskPenalty(modules, size) {
  const get = (r, c) => modules[r * size + c];
  let score = 0;

  // rule 1: runs
  for (let r = 0; r < size; r++) {
    let run = 1;
    for (let c = 1; c < size; c++) {
      if (get(r, c) === get(r, c - 1)) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < size; c++) {
    let run = 1;
    for (let r = 1; r < size; r++) {
      if (get(r, c) === get(r - 1, c)) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  // rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) for (let c = 0; c < size - 1; c++) {
    const v = get(r, c);
    if (v === get(r, c + 1) && v === get(r + 1, c) && v === get(r + 1, c + 1)) score += 3;
  }
  // rule 3: 1:1:3:1:1 finder-like
  const patt = [1, 0, 1, 1, 1, 0, 1];
  const countLine = (line) => {
    let n = 0;
    const l = line.length;
    for (let i = 0; i + 10 < l; i++) {
      const a = line.slice(i, i + 11).join("");
      const b = line.slice(i, i + 11).slice().reverse().join("");
      const head = line.slice(0, Math.max(0, i + 10));
      if (a === [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0].join("")) n++;
      if (a === [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1].join("")) n++;
    }
    return n;
  };
  for (let r = 0; r < size; r++) {
    const line = [];
    for (let c = 0; c < size; c++) line.push(get(r, c));
    score += countLine(line) * 40;
  }
  for (let c = 0; c < size; c++) {
    const line = [];
    for (let r = 0; r < size; r++) line.push(get(r, c));
    score += countLine(line) * 40;
  }
  // rule 4: dark proportion
  let dark = 0;
  for (let i = 0; i < size * size; i++) if (modules[i]) dark++;
  const percent = (dark * 100) / (size * size);
  const prev = Math.floor(percent / 5) * 5;
  const next = Math.ceil(percent / 5) * 5;
  score += Math.min(percent - prev, next - percent) * 10;
  return score;
}

/** Given the functional data matrix, try 8 masks and pick the lowest penalty. */
function maskAndFormat(modules, size) {
  const funcMask = maskTemplate(size);
  let best = { mask: 0, bits: formatInfoBits(0), penalty: Infinity };
  for (let m = 0; m < 8; m++) {
    const copy = Uint8Array.from(modules);
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
      if (!funcMask[r * size + c] && MASKS[m](r, c)) copy[r * size + c] ^= 1;
    }
    const bits = formatInfoBits(m);
    const final = Uint8Array.from(copy);
    placeFormat(final, size, bits);
    const p = maskPenalty(final, size);
    if (p < best.penalty) best = { mask: m, bits, penalty: p };
  }
  return best;
}

/** Which cells are function modules (need to know to skip in masking)? */
function maskTemplate(size) {
  // We can't easily rebuild the func map here; reconstruct it the same way.
  return buildFuncMap(size);
}

function buildFuncMap(size) {
  const func = new Uint8Array(size * size);
  const mark = (r, c, v = 1) => { if (r >= 0 && r < size && c >= 0 && c < size) func[r * size + c] = v; };
  const finder = (row, col) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) mark(row + r, col + c);
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) { mark(6, i); mark(i, 6); }
  const aligns = size >= 25 ? [] : ALIGNMENT_PATTERN[(size - 21) / 4 + 1] || [];
  const version = (size - 21) / 4 + 1;
  const alignsV = ALIGNMENT_PATTERN[version] || [];
  if (version >= 2) {
    for (const ay of alignsV) for (const ax of alignsV) {
      const overlapped = (ay === 6 && ax === 6) || (ay === 6 && ax === size - 7) || (ay === size - 7 && ax === 6);
      if (overlapped) continue;
      for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) mark(ay + r, ax + c);
    }
  }
  mark(size - 8, 8);
  // format info cells (both copies)
  const fmtCells = [];
  const cell = (r, c) => { if (r >= 0 && r < size && c >= 0 && c < size) fmtCells.push([r, c]); };
  for (let i = 0; i <= 5; i++) cell(8, i);
  cell(8, 7); cell(8, 8); cell(7, 8);
  for (let i = 0; i <= 5; i++) cell(i, 8);
  for (let i = 0; i < 7; i++) cell(size - 1 - i, 8);
  for (let i = 0; i < 8; i++) cell(8, size - 1 - i);
  for (const [r, c] of fmtCells) func[r * size + c] = 1;
  return func;
}

/** Apply chosen mask + format info to produce the final matrix. */
function finishQr(modules, size, version) {
  const func = buildFuncMap(size);
  const { mask, bits } = maskAndFormat(modules, size);
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
    if (!func[r * size + c] && MASKS[mask](r, c)) modules[r * size + c] ^= 1;
  }
  placeFormat(modules, size, bits);
  return { version, size, modules, ecLevel: "L" };
}

/* ---------------------------------------------------------------- render */

/** Render a QR matrix into an SVG data URI (quiet zone 4 modules, scale px/module). */
export function qrToSvg(qr, scale = 8) {
  const quiet = 4;
  const total = qr.size + quiet * 2;
  const rects = [];
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.modules[r * qr.size + c]) {
        rects.push(`M${c + quiet} ${r + quiet}h1v1h-1z`);
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${total * scale}" height="${total * scale}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path fill="black" d="${rects.join("")}"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Convenience: encode text → SVG data URI. */
export function textToQrSvg(text) {
  return qrToSvg(encodeQr(text));
}

/** Test surface — internal primitives exposed for verification only. */
export { rsEncode, formatInfoBits as formatInfoBitsReimpl };
