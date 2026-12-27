/**
 * Browser stand-in for `node:crypto`.
 *
 * The analysis engine's service module graph imports Node-only helpers from
 * `node:crypto` (atomic writes / disk cache / contract signatures), and
 * `service/src/write-atomic.ts` calls `randomBytes` at module scope. Mapping
 * `crypto` to webpack's empty `false` fallback crashed engine loading with
 * `randomBytes is not a function`.
 *
 * Implement the small synchronous surface the browser-reachable paths use:
 * randomBytes() via Web Crypto, SHA-256 via pure JS (createHash/createHmac),
 * timingSafeEqual. Asymmetric signing APIs are Node-only and throw if invoked.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

function sha256(data: Uint8Array): Uint8Array {
  const len = data.length;
  const bitLenHi = Math.floor(len / 0x20000000) >>> 0;
  const bitLenLo = (len << 3) >>> 0;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi);
  view.setUint32(paddedLen - 4, bitLenLo);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => outView.setUint32(i * 4, v));
  return out;
}

function toBytes(input: string | Uint8Array | ArrayBuffer, encoding = "utf8"): Uint8Array {
  if (typeof input === "string") {
    if (encoding === "hex") {
      const out = new Uint8Array(input.length >>> 1);
      for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(input.slice(i * 2, i * 2 + 2), 16);
      }
      return out;
    }
    if (encoding === "base64") {
      const raw = atob(input);
      const out = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
      return out;
    }
    return new TextEncoder().encode(input);
  }
  if (input instanceof Uint8Array) return input;
  return new Uint8Array(input);
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function encodeDigest(bytes: Uint8Array, encoding?: string): string | Uint8Array {
  if (encoding === "hex") return toHex(bytes);
  if (encoding === "base64") {
    let raw = "";
    for (const b of bytes) raw += String.fromCharCode(b);
    return btoa(raw);
  }
  return bytes;
}

function assertSha256(algorithm: string): void {
  if (String(algorithm).toLowerCase().replace("-", "") !== "sha256") {
    throw new Error(`node:crypto.${algorithm} is not available in the browser bundle (sha256 only)`);
  }
}

export interface HashLike {
  update(data: string | Uint8Array | ArrayBuffer, encoding?: string): HashLike;
  digest(encoding?: string): string | Uint8Array;
}

export function createHash(algorithm: string): HashLike {
  assertSha256(algorithm);
  const chunks: Uint8Array[] = [];
  const hash: HashLike = {
    update(data, encoding) {
      chunks.push(toBytes(data, encoding));
      return hash;
    },
    digest(encoding) {
      return encodeDigest(sha256(concatBytes(chunks)), encoding);
    },
  };
  return hash;
}

export function createHmac(algorithm: string, key: string | Uint8Array): HashLike {
  assertSha256(algorithm);
  const keyBytes = toBytes(key);
  const blockSize = 64;
  const normalized = keyBytes.length > blockSize ? sha256(keyBytes) : keyBytes;
  const ipad = new Uint8Array(blockSize);
  const opad = new Uint8Array(blockSize);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < normalized.length; i++) {
    ipad[i]! ^= normalized[i]!;
    opad[i]! ^= normalized[i]!;
  }
  const innerChunks: Uint8Array[] = [ipad];
  const hmac: HashLike = {
    update(data, encoding) {
      innerChunks.push(toBytes(data, encoding));
      return hmac;
    },
    digest(encoding) {
      const inner = sha256(concatBytes(innerChunks));
      return encodeDigest(sha256(concatBytes([opad, inner])), encoding);
    },
  };
  return hmac;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function randomBytes(size: number): { toString(encoding?: string): string } {
  const bytes = new Uint8Array(size);
  globalThis.crypto.getRandomValues(bytes);
  return {
    toString(encoding = "utf8") {
      if (encoding === "hex") return toHex(bytes);
      if (encoding === "base64") return encodeDigest(bytes, "base64") as string;
      let raw = "";
      for (const b of bytes) raw += String.fromCharCode(b);
      return raw;
    },
  };
}

function unsupported(name: string): never {
  throw new Error(`node:crypto.${name} is not available in the browser bundle`);
}

export const createPrivateKey = (_key: unknown): never => unsupported("createPrivateKey");
export const createPublicKey = (_key: unknown): never => unsupported("createPublicKey");
export const generateKeyPairSync = (_type: string, _options?: unknown): never =>
  unsupported("generateKeyPairSync");
export const sign = (_algorithm: string, _data: unknown, _key: unknown): never => unsupported("sign");
export const verify = (_algorithm: string, _data: unknown, _key: unknown, _signature: unknown): never =>
  unsupported("verify");
export const getCiphers = (): string[] => [];
export const getHashes = (): string[] => [];

export default {
  createHash,
  createHmac,
  timingSafeEqual,
  randomBytes,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  getCiphers,
  getHashes,
};
