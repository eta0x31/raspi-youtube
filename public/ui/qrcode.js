// Tiny dependency-free QR Code generator (byte mode), ported compactly from the
// public-domain Project Nayuki implementation. We generate QR codes locally
// instead of calling an external service because the URLs embed the private
// access code — it must never leave the device. Output: a boolean module matrix,
// plus small SVG / canvas helpers used by the home QR cards and the share page.
//
// Supports all versions 1–40 and ECC levels L/M/Q/H; byte segments only (enough
// for URLs). Verified against the `qrcode` npm package (see scripts/qr-verify.js).

const ECC = { L: 0, M: 1, Q: 2, H: 3 };

// Per (ecl, version) tables (index 0 = padding / illegal).
const ECC_CODEWORDS_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];
const NUM_ERROR_CORRECTION_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

function numDataCodewords(ver, ecl) {
  const totalCodewords = Math.floor(getNumRawDataModules(ver) / 8);
  const blocks = NUM_ERROR_CORRECTION_BLOCKS[ecl][ver];
  const eccPerBlock = ECC_CODEWORDS_PER_BLOCK[ecl][ver];
  return totalCodewords - eccPerBlock * blocks;
}

function getNumRawDataModules(ver) {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

// --- Reed-Solomon over GF(256), primitive poly 0x11D --------------------------
function rsComputeDivisor(degree) {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = rsMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = rsMul(root, 0x02);
  }
  return result;
}
function rsComputeRemainder(data, divisor) {
  const result = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < result.length; i++) result[i] ^= rsMul(divisor[i], factor);
  }
  return result;
}
function rsMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

class BitBuffer extends Array {
  appendBits(val, len) {
    for (let i = len - 1; i >= 0; i--) this.push((val >>> i) & 1);
  }
}

// --- the QR code --------------------------------------------------------------
class QrCode {
  constructor(version, ecl, dataCodewords, mask) {
    this.version = version;
    this.ecl = ecl;
    this.size = version * 4 + 17;
    this.modules = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
    this.isFunction = Array.from({ length: this.size }, () => new Array(this.size).fill(false));

    this.#drawFunctionPatterns();
    const allCodewords = this.#addEccAndInterleave(dataCodewords);
    this.#drawCodewords(allCodewords);

    if (mask < 0) {
      let minPenalty = Infinity;
      for (let i = 0; i < 8; i++) {
        this.#applyMask(i);
        this.#drawFormatBits(i);
        const penalty = this.#getPenaltyScore();
        if (penalty < minPenalty) { mask = i; minPenalty = penalty; }
        this.#applyMask(i);
      }
    }
    this.mask = mask;
    this.#applyMask(mask);
    this.#drawFormatBits(mask);
  }

  get(x, y) { return this.modules[y][x]; }

  #setFunction(x, y, isDark) {
    this.modules[y][x] = isDark;
    this.isFunction[y][x] = true;
  }

  #drawFunctionPatterns() {
    const size = this.size;
    for (let i = 0; i < size; i++) {
      this.#setFunction(6, i, i % 2 === 0);
      this.#setFunction(i, 6, i % 2 === 0);
    }
    this.#drawFinder(3, 3);
    this.#drawFinder(size - 4, 3);
    this.#drawFinder(3, size - 4);

    const alignPos = this.#alignmentPatternPositions();
    const n = alignPos.length;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (!((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0))) {
          this.#drawAlignment(alignPos[i], alignPos[j]);
        }
      }
    }
    this.#drawFormatBits(0);
    this.#drawVersion();
  }

  #drawFinder(x, y) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const xx = x + dx;
        const yy = y + dy;
        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) {
          this.#setFunction(xx, yy, dist !== 2 && dist !== 4);
        }
      }
    }
  }

  #drawAlignment(x, y) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        this.#setFunction(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  #drawFormatBits(mask) {
    // Format bits = ECC indicator (L=1,M=0,Q=3,H=2) << 3 | mask, with BCH ECC.
    const formatEcl = [1, 0, 3, 2][this.ecl];
    const fdata = (formatEcl << 3) | mask;
    let rem = fdata;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((fdata << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) this.#setFunction(8, i, getBit(bits, i));
    this.#setFunction(8, 7, getBit(bits, 6));
    this.#setFunction(8, 8, getBit(bits, 7));
    this.#setFunction(7, 8, getBit(bits, 8));
    for (let i = 9; i < 15; i++) this.#setFunction(14 - i, 8, getBit(bits, i));
    for (let i = 0; i < 8; i++) this.#setFunction(this.size - 1 - i, 8, getBit(bits, i));
    for (let i = 8; i < 15; i++) this.#setFunction(8, this.size - 15 + i, getBit(bits, i));
    this.#setFunction(8, this.size - 8, true);
  }

  #drawVersion() {
    if (this.version < 7) return;
    let rem = this.version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (this.version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = getBit(bits, i);
      const a = this.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      this.#setFunction(a, b, bit);
      this.#setFunction(b, a, bit);
    }
  }

  #alignmentPatternPositions() {
    const ver = this.version;
    if (ver === 1) return [];
    const numAlign = Math.floor(ver / 7) + 2;
    const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2;
    const result = [6];
    for (let pos = this.size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
    return result;
  }

  #addEccAndInterleave(data) {
    const ver = this.version;
    const ecl = this.ecl;
    const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecl][ver];
    const blockEccLen = ECC_CODEWORDS_PER_BLOCK[ecl][ver];
    const rawCodewords = Math.floor(getNumRawDataModules(ver) / 8);
    const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
    const shortBlockLen = Math.floor(rawCodewords / numBlocks);

    const blocks = [];
    const rsDiv = rsComputeDivisor(blockEccLen);
    for (let i = 0, k = 0; i < numBlocks; i++) {
      const datLen = shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1);
      const dat = data.slice(k, k + datLen);
      k += datLen;
      const ecc = rsComputeRemainder(dat, rsDiv);
      const block = Array.from(dat);
      if (i < numShortBlocks) block.push(0); // placeholder for interleave alignment
      block.push(...ecc);
      blocks.push(block);
    }

    const result = [];
    for (let i = 0; i < blocks[0].length; i++) {
      for (let j = 0; j < blocks.length; j++) {
        if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) {
          result.push(blocks[j][i]);
        }
      }
    }
    return result;
  }

  #drawCodewords(data) {
    let i = 0;
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < this.size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? this.size - 1 - vert : vert;
          if (!this.isFunction[y][x] && i < data.length * 8) {
            this.modules[y][x] = getBit(data[i >>> 3], 7 - (i & 7));
            i++;
          }
        }
      }
    }
  }

  #applyMask(mask) {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        let invert;
        switch (mask) {
          case 0: invert = (x + y) % 2 === 0; break;
          case 1: invert = y % 2 === 0; break;
          case 2: invert = x % 3 === 0; break;
          case 3: invert = (x + y) % 3 === 0; break;
          case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
          case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
          case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          default: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        }
        if (!this.isFunction[y][x] && invert) this.modules[y][x] = !this.modules[y][x];
      }
    }
  }

  #getPenaltyScore() {
    const size = this.size;
    const mod = this.modules;
    let result = 0;

    // Rule 1/3: adjacent runs + finder-like patterns, rows then columns.
    for (let y = 0; y < size; y++) {
      let runColor = false, runLen = 0;
      const runHistory = [0, 0, 0, 0, 0, 0, 0];
      for (let x = 0; x < size; x++) {
        if (mod[y][x] === runColor) {
          runLen++;
          if (runLen === 5) result += 3;
          else if (runLen > 5) result++;
        } else {
          this.#finderAddHistory(runLen, runHistory);
          if (!runColor) result += this.#finderCount(runHistory) * 40;
          runColor = mod[y][x]; runLen = 1;
        }
      }
      result += this.#finderTerminate(runColor, runLen, runHistory) * 40;
    }
    for (let x = 0; x < size; x++) {
      let runColor = false, runLen = 0;
      const runHistory = [0, 0, 0, 0, 0, 0, 0];
      for (let y = 0; y < size; y++) {
        if (mod[y][x] === runColor) {
          runLen++;
          if (runLen === 5) result += 3;
          else if (runLen > 5) result++;
        } else {
          this.#finderAddHistory(runLen, runHistory);
          if (!runColor) result += this.#finderCount(runHistory) * 40;
          runColor = mod[y][x]; runLen = 1;
        }
      }
      result += this.#finderTerminate(runColor, runLen, runHistory) * 40;
    }

    // Rule 2: 2x2 same-color blocks.
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = mod[y][x];
        if (c === mod[y][x + 1] && c === mod[y + 1][x] && c === mod[y + 1][x + 1]) result += 3;
      }
    }

    // Rule 4: dark/light balance.
    let dark = 0;
    for (const row of mod) for (const v of row) if (v) dark++;
    const total = size * size;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    result += k * 10;
    return result;
  }

  #finderCount(h) {
    const n = h[1];
    const core = n > 0 && h[2] === n && h[3] === n * 3 && h[4] === n && h[5] === n;
    return (core && h[0] >= n * 4 && h[6] >= n ? 1 : 0) + (core && h[6] >= n * 4 && h[0] >= n ? 1 : 0);
  }
  #finderAddHistory(runLen, h) {
    if (h[0] === 0) runLen += this.size; // light border on the initial run
    h.pop(); h.unshift(runLen);
  }
  #finderTerminate(runColor, runLen, h) {
    if (runColor) { this.#finderAddHistory(runLen, h); runLen = 0; }
    runLen += this.size;
    this.#finderAddHistory(runLen, h);
    return this.#finderCount(h);
  }
}

function getBit(x, i) { return ((x >>> i) & 1) !== 0; }

function pickVersion(dataLen, ecl) {
  for (let ver = 1; ver <= 40; ver++) {
    const capacityCodewords = numDataCodewords(ver, ecl);
    const charCountBits = ver <= 9 ? 8 : 16; // byte mode
    const needBits = 4 + charCountBits + dataLen * 8;
    if (needBits <= capacityCodewords * 8) return ver;
  }
  throw new Error('data too long for QR');
}

/**
 * Encode text (UTF-8 byte mode) into a QR module matrix.
 * @returns {{ size:number, get:(x,y)=>boolean, modules:boolean[][] }}
 */
export function qrMatrix(text, eclName = 'M') {
  const ecl = ECC[eclName] ?? ECC.M;
  const bytes = new TextEncoder().encode(text);
  const ver = pickVersion(bytes.length, ecl);
  const charCountBits = ver <= 9 ? 8 : 16;

  const bb = new BitBuffer();
  bb.appendBits(0x4, 4); // byte mode
  bb.appendBits(bytes.length, charCountBits);
  for (const b of bytes) bb.appendBits(b, 8);

  const dataCapacityBits = numDataCodewords(ver, ecl) * 8;
  bb.appendBits(0, Math.min(4, dataCapacityBits - bb.length));
  bb.appendBits(0, (8 - (bb.length % 8)) % 8);
  for (let pad = 0xec; bb.length < dataCapacityBits; pad ^= 0xec ^ 0x11) bb.appendBits(pad, 8);

  const dataCodewords = new Uint8Array(bb.length / 8);
  for (let i = 0; i < bb.length; i++) dataCodewords[i >>> 3] |= bb[i] << (7 - (i & 7));

  const qr = new QrCode(ver, ecl, dataCodewords, -1);
  return { size: qr.size, get: (x, y) => qr.get(x, y), modules: qr.modules };
}

/** Render a QR matrix to a crisp SVG string (scales to any size via CSS). */
export function qrSvg(text, { eclName = 'M', margin = 2, dark = '#000', light = 'transparent' } = {}) {
  const m = qrMatrix(text, eclName);
  const dim = m.size + margin * 2;
  let path = '';
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      if (m.get(x, y)) path += `M${x + margin},${y + margin}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">` +
    `<rect width="${dim}" height="${dim}" fill="${light}"/>` +
    `<path d="${path}" fill="${dark}"/></svg>`;
}

export default qrSvg;
