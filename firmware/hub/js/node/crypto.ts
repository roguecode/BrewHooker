/** node:crypto for the hub on the ESP32: hashes and HMACs (mbedTLS), random bytes (the hardware generator). */
import { Buffer } from 'buffer';

type Input = string | ArrayBufferView;
type Encoding = 'hex' | 'base64' | 'base64url' | 'latin1' | 'binary' | 'utf8' | 'utf-8';

const bytes = (data: Input, encoding?: Encoding): string | Uint8Array => {
  if (typeof data === 'string') return !encoding || encoding === 'utf8' || encoding === 'utf-8' ? data : Buffer.from(data, encoding);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

class Hash {
  private readonly chunks: (string | Uint8Array)[] = [];
  private finished = false;

  constructor(
    private readonly algorithm: string,
    private readonly key?: string | Uint8Array,
  ) {
    // Checks the algorithm now, as Node does.
    __node.hash(algorithm);
  }

  update(data: Input, encoding?: Encoding): this {
    if (this.finished) throw Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' });
    this.chunks.push(bytes(data, encoding));
    return this;
  }

  digest(): Buffer;
  digest(encoding: Encoding): string;
  digest(encoding?: Encoding): Buffer | string {
    if (this.finished) throw Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' });
    this.finished = true;
    const out =
      this.key === undefined ? __node.hash(this.algorithm, ...this.chunks) : __node.hmac(this.algorithm, this.key, ...this.chunks);
    const buf = Buffer.from(out.buffer, out.byteOffset, out.byteLength);
    return encoding ? buf.toString(encoding) : buf;
  }
}

export const createHash = (algorithm: string): Hash => new Hash(algorithm);
export const createHmac = (algorithm: string, key: Input): Hash => new Hash(algorithm, bytes(key));

/** PBKDF2 (RFC 8018), over mbedTLS's HMAC: a scale's setup code (10,000 rounds) takes the board under a second. */
export function pbkdf2Sync(password: Input, salt: Input, iterations: number, keylen: number, digest: string): Buffer {
  const key = bytes(password);
  const s = bytes(salt);
  const out = new Uint8Array(keylen);
  for (let block = 1, at = 0; at < keylen; block++) {
    let u = __node.hmac(digest, key, s, new Uint8Array([block >>> 24, (block >>> 16) & 255, (block >>> 8) & 255, block & 255]));
    const t = u.slice();
    for (let i = 1; i < iterations; i++) {
      u = __node.hmac(digest, key, u);
      for (let j = 0; j < t.length; j++) t[j] = t[j]! ^ u[j]!;
    }
    out.set(t.subarray(0, keylen - at), at);
    at += t.length;
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

export function randomBytes(size: number): Buffer {
  const r = __node.random(size);
  return Buffer.from(r.buffer, r.byteOffset, r.byteLength);
}

export function randomUUID(): string {
  const b = __node.random(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Buffer.from(b.buffer, b.byteOffset, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** An integer in [min, max), without bias. */
export function randomInt(min: number, max?: number): number {
  if (max === undefined) {
    max = min;
    min = 0;
  }
  const range = max - min;
  if (!(range > 0) || range > 2 ** 32) throw new RangeError('randomInt: bad range');
  const limit = Math.floor(2 ** 32 / range) * range;
  for (;;) {
    const b = __node.random(4);
    const v = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
    if (v < limit) return min + (v % range);
  }
}

export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean {
  if (a.byteLength !== b.byteLength) {
    throw Object.assign(new RangeError('Input buffers must have the same byte length'), { code: 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH' });
  }
  const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

interface ScryptOptions {
  N?: number;
  cost?: number;
  r?: number;
  blockSize?: number;
  p?: number;
  parallelization?: number;
}

/** Node's defaults: N 16384, r 8, p 1 (the owner PIN's hash depends on them). */
export function scryptSync(password: Input, salt: Input, keylen: number, opts: ScryptOptions = {}): Buffer {
  const n = opts.N ?? opts.cost ?? 16384;
  const r = opts.r ?? opts.blockSize ?? 8;
  const p = opts.p ?? opts.parallelization ?? 1;
  const out = __node.scrypt(bytes(password), bytes(salt), keylen, n, r, p);
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

export function scrypt(
  password: Input,
  salt: Input,
  keylen: number,
  a: ScryptOptions | ((err: Error | null, key?: Buffer) => void),
  b?: (err: Error | null, key?: Buffer) => void,
): void {
  const cb = typeof a === 'function' ? a : b!;
  const opts = typeof a === 'function' ? {} : a;
  setTimeout(() => {
    try {
      cb(null, scryptSync(password, salt, keylen, opts));
    } catch (err) {
      cb(err as Error);
    }
  }, 0);
}

export default { createHash, createHmac, randomBytes, randomUUID, randomInt, timingSafeEqual, scryptSync, scrypt };
