/**
 * Finding a RAPT device's `thingName` in page source from brew.rapt.io, and checking it against encrypted `PT B1`
 * Bluetooth adverts in the browser (including over plain http:// on a local network, where WebCrypto isn't available).
 */

import { raptControllerKindFrom } from './devices.js';

export interface RaptThingCandidate {
  thingName: string;
  name: string | null;
  /** Uppercase AA:BB:CC:DD:EE:FF when present in the page data. */
  mac: string | null;
  deviceType: string | null;
  /** Uppercase AA:BB:CC:DD:EE:FF of the external sensor (such as a Pill) linked to this controller, if any. */
  controlDeviceMac?: string | null;
  controlDeviceType?: string | null;
}

export interface RaptThingMatch extends RaptThingCandidate {
  /** Address of the recorded Bluetooth device this thingName matched, if any. */
  matchedAddress: string | null;
  /** Decoded °C when the advert is a RAPT Temperature Controller reading, or a Pressure Controller's gas temperature. */
  temperatureC: number | null;
  /** Decoded kPa (gauge) when the thingName is a RAPT Pressure Controller's. Missing from matches made before them. */
  pressureKpa?: number | null;
  /** True when the thingName decrypted a heard B1 advert or matched its embedded MAC. */
  verified: boolean;
}

/**
 * One-liner for the browser console on brew.rapt.io: re-fetches the page so client-side navigation doesn't hide the
 * device's data, unescapes Next.js script strings, and prints a table of { name, mac, thingName }.
 */
export const RAPT_THING_CONSOLE_SNIPPET =
  'fetch(location.href).then(r=>r.text()).then(t=>console.table([...new Map([...t.replaceAll(\'\\\\"\',\'"\').matchAll(/\\{[^{}]*"thing_?[Nn]ame":"([^"]+)"[^{}]*\\}/g)].map(([b,k])=>[k,{name:b.match(/"name":"([^"]+)"/)?.[1]??\'\',mac:b.match(/"mac(?:Address|_address)":"([^"_]+)/)?.[1]??\'\',thingName:k}])).values()]))';

/**
 * Bookmarklet for brew.rapt.io: fetches the current device page, finds its thingName, and opens a prompt with the
 * value pre-selected for copying.
 */
export const RAPT_THING_BOOKMARKLET =
  "javascript:void fetch(location.href).then(r=>r.text()).then(t=>{const d=[...new Map([...t.replaceAll('\\\\\"','\"').matchAll(/\\{[^{}]*\"thing_?[Nn]ame\":\"([^\"]+)\"[^{}]*\\}/g)].map(([b,k])=>[k,{n:b.match(/\"name\":\"([^\"]+)\"/)?.[1],k}])).values()];if(!d.length)alert(/thing_?name\\\\*\":null/i.test(t)?'RAPT has not given this device a thingName yet. Update its firmware to 2.0 or newer first.':'Open a device page on brew.rapt.io first.');else for(const x of d)prompt((x.n?x.n+' — ':'')+'Copy thingName:',x.k)})";

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** SHA-256 of raw bytes (works in plain-http browser contexts without SubtleCrypto). */
export function sha256Bytes(msg: Uint8Array): Uint8Array {
  const paddedLen = (msg.length + 9 + 63) & ~63;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  const bitsHi = Math.floor((msg.length * 8) / 0x1_0000_0000);
  const bitsLo = (msg.length * 8) >>> 0;
  view.setUint32(paddedLen - 8, bitsHi, false);
  view.setUint32(paddedLen - 4, bitsLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => outView.setUint32(i * 4, v, false));
  return out;
}

const SBOX = (() => {
  const s = new Uint8Array(256);
  let p = 1;
  let q = 1;
  do {
    p = p ^ (p << 1) ^ (p & 0x80 ? 0x11b : 0);
    p &= 0xff;
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q ^= q & 0x80 ? 0x09 : 0;
    q &= 0xff;
    const x = q ^ ((q << 1) | (q >>> 7)) ^ ((q << 2) | (q >>> 6)) ^ ((q << 3) | (q >>> 5)) ^ ((q << 4) | (q >>> 4));
    s[p] = (x ^ 0x63) & 0xff;
  } while (p !== 1);
  s[0] = 0x63;
  return s;
})();

const RCON = [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];
const xtime = (a: number) => ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;

/** Encrypts a single 16-byte block with AES-128 (ECB). */
export function aes128Block(key: Uint8Array, block: Uint8Array): Uint8Array {
  const rk = new Uint8Array(176);
  rk.set(key.subarray(0, 16));
  for (let i = 4; i < 44; i++) {
    let t0 = rk[(i - 1) * 4]!;
    let t1 = rk[(i - 1) * 4 + 1]!;
    let t2 = rk[(i - 1) * 4 + 2]!;
    let t3 = rk[(i - 1) * 4 + 3]!;
    if (i % 4 === 0) {
      const u = t0;
      t0 = SBOX[t1]! ^ RCON[i / 4]!;
      t1 = SBOX[t2]!;
      t2 = SBOX[t3]!;
      t3 = SBOX[u]!;
    }
    const prev = (i - 4) * 4;
    rk[i * 4] = rk[prev]! ^ t0;
    rk[i * 4 + 1] = rk[prev + 1]! ^ t1;
    rk[i * 4 + 2] = rk[prev + 2]! ^ t2;
    rk[i * 4 + 3] = rk[prev + 3]! ^ t3;
  }

  const st = new Uint8Array(16);
  for (let i = 0; i < 16; i++) st[i] = block[i]! ^ rk[i]!;

  for (let round = 1; round <= 10; round++) {
    for (let i = 0; i < 16; i++) st[i] = SBOX[st[i]!]!;
    // ShiftRows (column-major 4x4 state)
    const r1 = st[1]!;
    st[1] = st[5]!;
    st[5] = st[9]!;
    st[9] = st[13]!;
    st[13] = r1;
    const r2a = st[2]!;
    const r2b = st[6]!;
    st[2] = st[10]!;
    st[6] = st[14]!;
    st[10] = r2a;
    st[14] = r2b;
    const r3 = st[15]!;
    st[15] = st[11]!;
    st[11] = st[7]!;
    st[7] = st[3]!;
    st[3] = r3;

    if (round < 10) {
      for (let c = 0; c < 16; c += 4) {
        const a0 = st[c]!;
        const a1 = st[c + 1]!;
        const a2 = st[c + 2]!;
        const a3 = st[c + 3]!;
        const all = a0 ^ a1 ^ a2 ^ a3;
        st[c] = a0 ^ all ^ xtime(a0 ^ a1);
        st[c + 1] = a1 ^ all ^ xtime(a1 ^ a2);
        st[c + 2] = a2 ^ all ^ xtime(a2 ^ a3);
        st[c + 3] = a3 ^ all ^ xtime(a3 ^ a0);
      }
    }
    const base = round * 16;
    for (let i = 0; i < 16; i++) st[i] = st[i]! ^ rk[base + i]!;
  }
  return st;
}

const fromHex = (hex: string): Uint8Array | null => {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

const formatMac = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');

const normalizeMac = (raw: string | undefined | null): string | null => {
  if (!raw) return null;
  const m = /^([0-9A-Fa-f]{2})(?:[:-]?([0-9A-Fa-f]{2})){5}/.exec(raw.trim());
  if (!m) return null;
  const hex = raw.trim().slice(0, m[0].length).replace(/[:-]/g, '').toUpperCase();
  return hex.length === 12 ? hex.match(/../g)!.join(':') : null;
};

/** The 6-byte device MAC embedded in a 19-byte RAPT `PT B1` manufacturer payload (`0x4152`), or null. */
export function raptB1EmbeddedMac(manufacturerHex: string): string | null {
  if (manufacturerHex.length !== 38 || !/^5054b1/i.test(manufacturerHex)) return null;
  const bytes = fromHex(manufacturerHex.slice(6, 18));
  return bytes ? formatMac(bytes) : null;
}

export interface DecodedRaptB1 {
  embeddedMac: string;
  plaintextHex: string;
  plaintextAscii: string | null;
  /** True when the decrypted payload has a RAPT Temperature Controller's `[0-9a-f]{3}000` layout. */
  validControllerFormat: boolean;
  /** °C for a valid controller reading, or null (e.g. `fff000` sensor error or non-controller B1). */
  temperatureC: number | null;
  /**
   * True when the decrypted payload is six lowercase hex characters, as every RAPT device's has been so far (a
   * controller's, and a Pressure Controller's): with a wrong key that's next to impossible, so the key is right.
   */
  validHexFormat: boolean;
  /**
   * A RAPT Pressure Controller's gas temperature, °C: the first 3 hex characters, °C × 10 (as a controller's). Null
   * when it isn't one of those, or out of range. Only meaningful for a Pressure Controller.
   */
  gasTemperatureC: number | null;
  /**
   * A RAPT Pressure Controller's pressure above the air around it, kPa: the last 3 hex characters, psi × 10. Null when
   * it isn't one, or out of range. Only meaningful for a Pressure Controller.
   */
  pressureKpa: number | null;
}

/** The highest raw temperature (°C × 10) taken as a reading: 120 °C. */
const MAX_RAW_TEMP = 1200;
/** The highest raw pressure (psi × 10) taken as a reading: 150 psi, past the 115 psi a regulator is rated to. */
const MAX_RAW_PSI = 1500;
const KPA_PER_PSI = 6.894757293168361;

/** UTF-8 bytes of a string (pure ES, so `src/shared` needs neither DOM `TextEncoder` nor Node `Buffer`). */
export function utf8Bytes(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      c = 0x10000 + (((c & 0x3ff) << 10) | (str.charCodeAt(++i) & 0x3ff));
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/**
 * Decrypts a 19-byte RAPT `PT B1` manufacturer payload (`"PT" B1 mac[6] nonce[4] data[6]`) using `thingName`.
 * Key = `SHA256(thingName)[:16]`; keystream = `AES-128-ECB(key, nonce || 0^12)[:6]`.
 *
 * The 6 bytes are ASCII hex. A Temperature Controller or Fermentation Chamber sends 3 characters of °C × 10, then
 * "000". A Pressure Controller (thingName `SpundingValve-…`) sends 3 of its gas temperature, °C × 10, then 3 of its
 * pressure above the air around it, psi × 10: "119143" is 28.1 °C and 32.3 psi (worked out from a recording made in
 * regulator mode, issue #61, where it topped the pressure up each time it fell 1 psi, its default hysteresis, below
 * the target). How either sends a temperature below 0 °C, or a Pressure Controller a pressure below the air's, hasn't
 * been seen: those raw values aren't taken as readings.
 */
export function decryptRaptB1(manufacturerHex: string, thingName: string): DecodedRaptB1 | null {
  if (!thingName || thingName.includes('\0') || manufacturerHex.length !== 38 || !/^5054b1/i.test(manufacturerHex)) return null;
  const packet = fromHex(manufacturerHex);
  if (!packet) return null;
  const embeddedMac = formatMac(packet.subarray(3, 9));
  const key = sha256Bytes(utf8Bytes(thingName)).subarray(0, 16);
  const counterBlock = new Uint8Array(16);
  counterBlock.set(packet.subarray(9, 13), 0);
  const stream = aes128Block(key, counterBlock);
  const plain = new Uint8Array(6);
  for (let i = 0; i < 6; i++) plain[i] = packet[13 + i]! ^ stream[i]!;
  const plaintextHex = toHex(plain);
  const printable = plain.every((b) => b >= 0x20 && b <= 0x7e);
  const plaintextAscii = printable ? String.fromCharCode(...plain) : null;
  const validControllerFormat = plaintextAscii !== null && /^[0-9a-f]{3}000$/.test(plaintextAscii);
  const validHexFormat = plaintextAscii !== null && /^[0-9a-f]{6}$/.test(plaintextAscii);
  const rawTemp = validHexFormat ? parseInt(plaintextAscii.slice(0, 3), 16) : null;
  const rawPsi = validHexFormat ? parseInt(plaintextAscii.slice(3), 16) : null;
  const temp = rawTemp !== null && rawTemp <= MAX_RAW_TEMP ? rawTemp / 10 : null;
  return {
    embeddedMac,
    plaintextHex,
    plaintextAscii,
    validControllerFormat,
    temperatureC: validControllerFormat ? temp : null,
    validHexFormat,
    gasTemperatureC: temp,
    pressureKpa: rawPsi !== null && rawPsi <= MAX_RAW_PSI ? Math.round((rawPsi / 10) * KPA_PER_PSI * 1000) / 1000 : null,
  };
}

/**
 * Whether the thingName an advert was decrypted with is that device's: true when it gives hex characters, false when
 * what comes out isn't even text. Null for any other text, a layout that hasn't been seen, so it says nothing.
 */
export const thingNameFits = (dec: DecodedRaptB1): boolean | null =>
  dec.validHexFormat ? true : dec.plaintextAscii === null ? false : null;

/** Builds a 19-byte RAPT `PT B1` manufacturer payload in hex (for tests and simulators). */
export function encodeRaptB1(macHex: string, nonceHex: string, plainAscii: string, thingName: string): string {
  const mac = fromHex(macHex.replace(/[:-]/g, ''));
  const nonce = fromHex(nonceHex);
  const plain = utf8Bytes(plainAscii);
  if (!mac || mac.length !== 6 || !nonce || nonce.length !== 4 || plain.length !== 6) {
    throw new Error('Invalid RAPT B1 test inputs');
  }
  const key = sha256Bytes(utf8Bytes(thingName)).subarray(0, 16);
  const counterBlock = new Uint8Array(16);
  counterBlock.set(nonce, 0);
  const stream = aes128Block(key, counterBlock);
  const enc = new Uint8Array(6);
  for (let i = 0; i < 6; i++) enc[i] = plain[i]! ^ stream[i]!;
  return `5054b1${toHex(mac)}${toHex(nonce)}${toHex(enc)}`;
}

const VALID_THING = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,126}$/;
const BARE_MAC = /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/;
const UUID_THING = /\b([A-Za-z][A-Za-z0-9_]*-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\b/g;

/** A device's own details, with its firmware, on a page that says it has no thingName. */
const NO_THING = /\{(?=[^{}]*"firmwareVersion"\s*:)[^{}]*"thing_?[Nn]ame"\s*:\s*null[^{}]*/;

const isPlausibleThingName = (s: string): boolean =>
  VALID_THING.test(s) && !s.startsWith('$') && s !== 'null' && s !== 'undefined' && !/^https?:/i.test(s) && !BARE_MAC.test(s);

/**
 * Joins Next.js `self.__next_f.push([1, "..."])` chunks so a `<script>` split across `thingName` is healed, and returns
 * the remaining text with those script pushes removed so split halves aren't scanned twice.
 */
function splitNextFlight(input: string): { flight: string; rest: string } {
  const chunks: string[] = [];
  const complete = /self\.__next_f\.push\(\[\s*\d+\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]\)/g;
  let rest = input.replace(complete, (_full, body: string) => {
    try {
      chunks.push(JSON.parse(`"${body}"`) as string);
    } catch {
      chunks.push(unescapeQuotes(body));
    }
    return ' ';
  });
  // A manually copied chunk may be cut off before the closing `"])`.
  const truncated = /self\.__next_f\.push\(\[\s*\d+\s*,\s*"((?:[^"\\]|\\.)*)$/.exec(rest);
  if (truncated) {
    chunks.push(unescapeQuotes(truncated[1]!));
    rest = rest.slice(0, truncated.index);
  }
  return { flight: chunks.join(''), rest };
}

function unescapeQuotes(s: string): string {
  let out = s.replace(/&quot;|&#34;/gi, '"').replace(/\\u0022/gi, '"');
  for (let i = 0; i < 3 && out.includes('\\"'); i++) out = out.replaceAll('\\"', '"').replaceAll('\\\\', '\\');
  return out;
}

/**
 * Extracts RAPT `thingName` values (with device name, MAC and type when nearby in the page data) from anything a user
 * pastes: full `brew.rapt.io` HTML page source, a Next.js script chunk, a Network JSON response, console output, or a
 * bare `thingName`.
 */
export function extractRaptThings(input: string): RaptThingCandidate[] {
  const trimmed = input.trim();
  if (!trimmed) return [];

  const found = new Map<string, RaptThingCandidate & { fromDetail: boolean }>();
  const record = (thingName: string, patch: Partial<RaptThingCandidate> = {}, fromDetail = false) => {
    const clean = thingName.trim();
    if (!isPlausibleThingName(clean)) return;
    const prev = found.get(clean);
    if (!prev) {
      found.set(clean, {
        thingName: clean,
        name: patch.name ?? null,
        mac: patch.mac ?? null,
        deviceType: patch.deviceType ?? null,
        controlDeviceMac: patch.controlDeviceMac ?? null,
        controlDeviceType: patch.controlDeviceType ?? null,
        fromDetail,
      });
      return;
    }
    if (fromDetail && !prev.fromDetail) {
      prev.fromDetail = true;
      if (patch.name) prev.name = patch.name;
      if (patch.mac) prev.mac = patch.mac;
      if (patch.deviceType) prev.deviceType = patch.deviceType;
      if (patch.controlDeviceMac) prev.controlDeviceMac = patch.controlDeviceMac;
      if (patch.controlDeviceType) prev.controlDeviceType = patch.controlDeviceType;
    } else {
      prev.name ??= patch.name ?? null;
      prev.mac ??= patch.mac ?? null;
      prev.deviceType ??= patch.deviceType ?? null;
      prev.controlDeviceMac ??= patch.controlDeviceMac ?? null;
      prev.controlDeviceType ??= patch.controlDeviceType ?? null;
    }
  };

  const { flight, rest } = splitNextFlight(trimmed);
  const sources = [flight, unescapeQuotes(rest)].filter((s) => s.trim().length > 0);
  for (const text of sources) {
    // 1. Flat JSON objects carrying thingName / thing_name (such as detail on brew.rapt.io or GraphQL responses).
    for (const m of text.matchAll(/\{[^{}]*"thing_?[Nn]ame"\s*:\s*"([^"]+)"[^{}]*\}/g)) {
      const block = m[0];
      const thingName = m[1]!;
      const name = /"name"\s*:\s*"([^"]+)"/.exec(block)?.[1] ?? null;
      const mac = normalizeMac(/"mac(?:Address|_address)"\s*:\s*"([^"]+)"/.exec(block)?.[1]);
      const deviceType = /"(?:deviceType|device_type|thingType)"\s*:\s*"([^"]+)"/.exec(block)?.[1] ?? null;
      const controlDeviceMac = normalizeMac(/"controlDeviceMacAddress"\s*:\s*"([^"]+)"/.exec(block)?.[1]);
      const controlDeviceType = /"controlDeviceType"\s*:\s*"([^"]+)"/.exec(block)?.[1] ?? null;
      const fromDetail = mac !== null || /"firmwareVersion"\s*:/.test(block);
      record(thingName, { name, mac, deviceType, controlDeviceMac, controlDeviceType }, fromDetail);
    }
    // 2. Standalone "thingName": "..." fields (e.g. truncated pastes).
    for (const m of text.matchAll(/"thing_?[Nn]ame"\s*:\s*"([^"]+)"/g)) {
      record(m[1]!);
    }
    // 3. Prefix-<UUID> tokens (e.g. copied from console.table or bookmarklet output).
    for (const m of text.matchAll(UUID_THING)) {
      record(m[1]!);
    }
  }

  // The device's own page says it has none: one found elsewhere on it (a notification, say) is another device's.
  if (![...found.values()].some((c) => c.fromDetail) && sources.some((text) => NO_THING.test(text))) return [];

  // 4. A bare thingName pasted on its own (with or without surrounding quotes).
  if (found.size === 0) {
    const unquoted = trimmed.replace(/^['"`]+|['"`]+$/g, '').trim();
    if (!/\s/.test(unquoted) && !/[<>={}[\]]/.test(unquoted) && isPlausibleThingName(unquoted)) {
      record(unquoted);
    }
  }

  return [...found.values()].sort((a, b) => Number(b.fromDetail) - Number(a.fromDetail)).map(({ fromDetail: _d, ...c }) => c);
}

/** Why there's no thingName in what was pasted, when that can be told. */
export type NoRaptThing =
  /** The device's own page, but RAPT hasn't given it one. `outdated` when that's because of its firmware. */
  | { reason: 'none-yet'; name: string | null; firmware: string | null; outdated: boolean }
  /** A page listing devices, with links to the own pages of those that need a thingName. */
  | { reason: 'device-list'; devices: { name: string; url: string }[] };

/**
 * Says why `extractRaptThings` found nothing in page source from brew.rapt.io. RAPT gives a device its thingName when
 * it's upgraded to 2.x firmware: before that (1.5.0, or a date like 20250319_055542) its page has `"thingName":null`.
 */
export function whyNoRaptThing(input: string): NoRaptThing | null {
  const { flight, rest } = splitNextFlight(input);
  const text = `${flight}\n${unescapeQuotes(rest)}`;

  const block = NO_THING.exec(text)?.[0];
  if (block) {
    const firmware = /"firmwareVersion"\s*:\s*"([^"]+)"/.exec(block)?.[1] ?? null;
    const name = /"name"\s*:\s*"([^"]+)"/.exec(block)?.[1] ?? null;
    return { reason: 'none-yet', name, firmware, outdated: firmware !== null && !/^([2-9]|\d\d)\./.test(firmware) };
  }

  const devices = new Map<string, string>();
  for (const m of text.matchAll(
    /"(\/devices\/([a-z-]+)\/([0-9a-f]{2}(?:-[0-9a-f]{2}){5})[\w-]*)"(?:\s*,\s*"aria-label"\s*:\s*"([^"]+)")?/gi,
  )) {
    const [, path, type, mac, label] = m;
    if (!raptControllerKindFrom(type!.replaceAll('-', ''))) continue;
    if (label || !devices.has(path!)) devices.set(path!, label ?? normalizeMac(mac)!);
  }
  if (devices.size === 0) return null;
  return { reason: 'device-list', devices: [...devices].map(([path, name]) => ({ name, url: `https://brew.rapt.io${path}` })) };
}

/**
 * Checks extracted `thingName` candidates against recorded Bluetooth devices' `PT B1` adverts, putting verified
 * matches first.
 */
export function matchRaptThings(
  candidates: readonly RaptThingCandidate[],
  devices: readonly { address: string; manufacturer: Readonly<Record<string, string>> }[],
): RaptThingMatch[] {
  const b1Devices = devices
    .map((d) => ({ address: d.address, hex: d.manufacturer['0x4152'] ?? '' }))
    .filter((d) => d.hex.length === 38 && /^5054b1/i.test(d.hex));

  return candidates
    .map((c): RaptThingMatch => {
      const pressure = raptControllerKindFrom(c.thingName, c.deviceType) === 'pressure-controller';
      for (const dev of b1Devices) {
        const dec = decryptRaptB1(dev.hex, c.thingName);
        if (!dec) continue;
        const macMatches = c.mac !== null && c.mac === dec.embeddedMac;
        if (dec.validHexFormat || macMatches) {
          return {
            ...c,
            matchedAddress: dev.address,
            temperatureC: pressure ? dec.gasTemperatureC : dec.temperatureC,
            pressureKpa: pressure ? dec.pressureKpa : null,
            verified: true,
          };
        }
      }
      return { ...c, matchedAddress: null, temperatureC: null, pressureKpa: null, verified: false };
    })
    .sort((a, b) => Number(b.verified) - Number(a.verified));
}
