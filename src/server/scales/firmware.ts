import { createHash } from 'node:crypto';
import { z } from 'zod';
import { md5, partitionTable } from '../screens/firmware.js';
import { parseVersion } from '../updates.js';

/**
 * RogueBrew Scale firmware, and the checks it has to pass before it goes anywhere. The firmware isn't part of the hub:
 * each of its releases on GitHub (SCALE_FIRMWARE_REPO) has an image for every board it supports, each described by a
 * manifest, and the hub fetches the one a board needs when it sets the board up over USB (firmware-source.ts). After
 * that the scale updates itself.
 */

/** Where things go in a scale's flash. The same for every board (the firmware's partitions.csv). */
export const SCALE_BOOT_AT = 0x0;
export const SCALE_APP_AT = 0x10000;
export const SCALE_APP_SIZE = 0x180000;
const PARTITIONS_AT = 0x8000;

/** The chip id an ESP32 app image carries at byte 12, by esptool's name for the chip. */
export const CHIP_IDS: Readonly<Record<string, number>> = {
  esp32: 0,
  esp32s2: 2,
  esp32c3: 5,
  esp32s3: 9,
  esp32c2: 12,
  esp32c6: 13,
  esp32h2: 16,
};

const CHIP_NAMES: Readonly<Record<number, string>> = {
  0: 'ESP32',
  2: 'ESP32-S2',
  5: 'ESP32-C3',
  9: 'ESP32-S3',
  12: 'ESP32-C2',
  13: 'ESP32-C6',
  16: 'ESP32-H2',
};

const MARKER = 'RBSCALE-FW:';

/** The model and version written into a scale firmware image ("RBSCALE-FW:<model>:<version>"), or null. */
export function scaleImageMarker(data: Uint8Array): { model: string; version: string } | null {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let at = buf.indexOf(MARKER); at >= 0; at = buf.indexOf(MARKER, at + 1)) {
    const end = buf.indexOf(0, at);
    const m = /^RBSCALE-FW:([a-z0-9-]+):(\d+\.\d+\.\d+[0-9A-Za-z.-]*)/.exec(buf.subarray(at, end < 0 ? at + 80 : end).toString('latin1'));
    if (m) return { model: m[1]!, version: m[2]! };
  }
  return null;
}

const u32 = (d: Uint8Array, at: number) => (d[at]! | (d[at + 1]! << 8) | (d[at + 2]! << 16) | (d[at + 3]! << 24)) >>> 0;

/**
 * What's wrong with an ESP32 app image for the chip with this id (empty if nothing): the header (the chip, SHA-256
 * appended), every segment inside the file, the checksum, the SHA-256, and that it fits the app partition.
 */
export function scaleImageProblems(d: Uint8Array, chipId: number): string[] {
  if (d.length < 64 || d[0] !== 0xe9) return ['not ESP32 firmware'];
  if ((d[12]! | (d[13]! << 8)) !== chipId) return [`not for the ${CHIP_NAMES[chipId] ?? `chip ${chipId}`}`];
  const segs = d[1]!;
  if (!segs || segs > 16) return ['bad segment count'];
  if (d[23] !== 1) return ['no SHA-256'];
  let pos = 24;
  let sum = 0xef;
  for (let s = 0; s < segs; s++) {
    if (pos + 8 > d.length) return ['segment past the end'];
    const len = u32(d, pos + 4);
    if (pos + 8 + len > d.length) return ['segment past the end'];
    for (let i = pos + 8; i < pos + 8 + len; i++) sum ^= d[i]!;
    pos += 8 + len;
  }
  while ((pos + 1) % 16) pos++;
  if (d[pos] !== sum) return ['bad checksum'];
  if (pos + 1 + 32 !== d.length) return ['length does not match the segments'];
  const digest = createHash('sha256')
    .update(d.subarray(0, pos + 1))
    .digest();
  if (!digest.equals(Buffer.from(d.subarray(pos + 1)))) return ["SHA-256 doesn't match"];
  if (d.length > SCALE_APP_SIZE) return [`${d.length} bytes is over the ${SCALE_APP_SIZE} the app partition holds`];
  return [];
}

/**
 * What's wrong with a scale's boot blob (empty if nothing): a boot loader image at its start, and a partition table with
 * the layout the firmware expects (two app slots big enough, the first where the app goes).
 */
export function scaleBootProblems(d: Uint8Array): string[] {
  if (d.length !== SCALE_APP_AT - SCALE_BOOT_AT) return ['wrong size'];
  if (d[0] !== 0xe9) return ['no boot loader'];
  const table = d.subarray(PARTITIONS_AT - SCALE_BOOT_AT, PARTITIONS_AT - SCALE_BOOT_AT + 0xc00);
  const parts = partitionTable(table);
  const md5At = parts.length * 32;
  if (table[md5At] === 0xeb && table[md5At + 1] === 0xeb) {
    const want = Buffer.from(table.subarray(md5At + 16, md5At + 32));
    if (!createHash('md5').update(table.subarray(0, md5At)).digest().equals(want)) return ["partition table MD5 doesn't match"];
  }
  const app0 = parts.find((p) => p.label === 'app0');
  const app1 = parts.find((p) => p.label === 'app1');
  if (!app0 || app0.offset !== SCALE_APP_AT || app0.size < SCALE_APP_SIZE || !app1 || app1.size < SCALE_APP_SIZE)
    return ['unexpected app partitions'];
  return [];
}

/** One board's firmware in a release: its manifest (<model>.json, and an entry in firmware.json's `boards`). */
export interface ScaleBoardFirmware {
  /** The firmware's name for the board ("rbscale-a"). */
  model: string;
  /** What people call it ("RogueBrew Scale board, Rev A"). */
  name: string;
  /** esptool's name for its chip ("esp32c3"). */
  chip: string;
  /** The chip id its image carries at byte 12. */
  chipId: number;
  version: string;
  api: number;
  /** The app (<model>.bin), written at appAt. */
  file: string;
  size: number;
  md5: string;
  sha256: string;
  /** The flash from 0 up to the app: boot loader, partition table, OTA data (<model>.boot.bin), written first. */
  boot: { file: string; at: number; size: number; md5: string; sha256: string };
  appAt: number;
  /** The flash it needs, MB. */
  flashMb: number;
}

/** A release of the scale firmware: its version, and the boards it has images for. */
export interface ScaleFirmwareRelease {
  version: string;
  api: number;
  /** The GitHub release's tag (null for a folder's, or pretend firmware). */
  tag: string | null;
  /** A pre-release. */
  beta: boolean;
  boards: ScaleBoardFirmware[];
}

/** A board's firmware, checked and ready to write. */
export interface ScaleFirmwareImage {
  board: ScaleBoardFirmware;
  /** The app. */
  data: Buffer;
  /** The flash from 0 to the app. */
  boot: Buffer;
}

const hex = (n: number) =>
  z
    .string()
    .regex(new RegExp(`^[0-9a-fA-F]{${n}}$`))
    .transform((s) => s.toLowerCase());
/** A file name in the release (and in the hub's copy of it): nothing that could be a path. */
const fileName = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}$/);
const version = z.string().refine((v) => parseVersion(v) !== null && !v.startsWith('v'), 'not a version');

const manifestSchema = z.object({
  model: z.string().regex(/^[a-z0-9-]{1,40}$/),
  name: z.string().trim().min(1).max(80),
  chip: z.string().regex(/^esp32[a-z0-9]{0,8}$/),
  chipId: z.number().int().min(0).max(0xffff),
  version,
  api: z.number().int().min(1),
  file: fileName,
  size: z.number().int().min(64).max(SCALE_APP_SIZE),
  md5: hex(32),
  sha256: hex(64),
  boot: z.object({
    file: fileName,
    // The same flash layout for every board: this is what the hub checks images against.
    at: z.literal(SCALE_BOOT_AT),
    size: z.literal(SCALE_APP_AT - SCALE_BOOT_AT),
    md5: hex(32),
    sha256: hex(64),
  }),
  appAt: z.literal(SCALE_APP_AT),
  flashMb: z.number().int().min(1).max(128),
});

/** A board's manifest, or null if it isn't one the hub can use (a chip id that isn't its chip's, say). */
export function parseManifest(raw: unknown): ScaleBoardFirmware | null {
  const r = manifestSchema.safeParse(raw);
  if (!r.success) return null;
  const known = CHIP_IDS[r.data.chip];
  if (known !== undefined && known !== r.data.chipId) return null;
  if (r.data.file === r.data.boot.file) return null;
  return r.data;
}

const releaseSchema = z.object({
  version,
  api: z.number().int().min(1),
  boards: z.array(z.unknown()).max(64),
  tag: z.string().max(64).nullable().optional(),
  beta: z.boolean().optional(),
});

/**
 * A release's firmware.json (`{"version", "api", "boards": [manifest...]}`), or null. Boards the hub can't use, or of
 * another version, are left out.
 */
export function parseFirmwareJson(raw: unknown): ScaleFirmwareRelease | null {
  const r = releaseSchema.safeParse(raw);
  if (!r.success) return null;
  const boards: ScaleBoardFirmware[] = [];
  for (const b of r.data.boards) {
    const m = parseManifest(b);
    if (m && m.version === r.data.version && !boards.some((x) => x.model === m.model)) boards.push(m);
  }
  return { version: r.data.version, api: r.data.api, tag: r.data.tag ?? null, beta: r.data.beta ?? false, boards };
}

export const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/**
 * What's wrong with a board's firmware (empty if nothing): its size and hashes against its manifest, then the checks
 * the board itself would make, that it's the firmware for that board and version, and the boot blob's layout.
 */
export function scaleFirmwareProblems(m: ScaleBoardFirmware, data: Uint8Array, boot: Uint8Array): string[] {
  for (const [what, d] of [
    [m, data],
    [m.boot, boot],
  ] as const) {
    if (d.length !== what.size) return [`${what.file} is ${d.length} bytes, not ${what.size}`];
    if (md5(d) !== what.md5) return [`${what.file}: MD5 doesn't match`];
    if (sha256(d) !== what.sha256) return [`${what.file}: SHA-256 doesn't match`];
  }
  const image = scaleImageProblems(data, m.chipId);
  if (image.length) return image.map((p) => `${m.file}: ${p}`);
  const marker = scaleImageMarker(data);
  if (marker?.model !== m.model || marker.version !== m.version) return [`${m.file} isn't the ${m.model} firmware ${m.version}`];
  return scaleBootProblems(boot).map((p) => `${m.boot.file}: ${p}`);
}
