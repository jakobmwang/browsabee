// @ts-check
/**
 * SHA-256 of bytes, in plain JavaScript. The browser's implementation (crypto.subtle) is available only on https and
 * localhost, and the page also runs over plain http on a local network. Used for the hash by which a report's CSP
 * allows its stylesheet (core/report.js).
 */

/** The round constants and the initial hash values: the fractional parts of the cube roots (K) and square roots (START)
 *  of the first primes. */
const K = new Int32Array(64);
const START = new Int32Array(8);
{
  const prime = (/** @type {number} */ n) => {
    for (let f = 2; f * f <= n; f++) if (n % f === 0) return false;
    return true;
  };
  const fraction = (/** @type {number} */ x) => ((x - Math.floor(x)) * 0x100000000) | 0;
  for (let n = 2, found = 0; found < 64; n++) {
    if (!prime(n)) continue;
    if (found < 8) START[found] = fraction(Math.sqrt(n));
    K[found] = fraction(Math.cbrt(n));
    found++;
  }
}

/** @param {number} x @param {number} n */
const rotate = (x, n) => (x >>> n) | (x << (32 - n));

/** @param {Uint8Array} bytes @returns {Uint8Array} the 32-byte digest */
export function sha256(bytes) {
  const length = bytes.length;
  const words = ((length + 9 + 63) >>> 6) << 4;
  const w = new Int32Array(words);
  for (let i = 0; i < length; i++) w[i >>> 2] |= bytes[i] << (24 - (i % 4) * 8);
  w[length >>> 2] |= 0x80 << (24 - (length % 4) * 8);
  w[words - 2] = Math.floor((length * 8) / 0x100000000);
  w[words - 1] = (length * 8) | 0;
  const h = Int32Array.from(START);
  const m = new Int32Array(64);
  for (let j = 0; j < words; j += 16) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) m[i] = w[j + i];
      else {
        const a = m[i - 15];
        const b = m[i - 2];
        m[i] = (m[i - 16] + (rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3)) + m[i - 7] + (rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10))) | 0;
      }
    }
    let [a, b, c, d, e, f, g, k] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (k + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + m[i]) | 0;
      const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      k = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += k;
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = h[i] >>> 24;
    out[i * 4 + 1] = h[i] >>> 16;
    out[i * 4 + 2] = h[i] >>> 8;
    out[i * 4 + 3] = h[i];
  }
  return out;
}
