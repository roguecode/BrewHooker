/**
 * Screen firmware on the ESP32 hub, in place of src/server/screens/firmware.ts (whose other exports it passes on). A Pi
 * has the firmware inside its server file; on the board it doesn't fit in the app slot with the rest. So the files this
 * build was made with (firmware/screen/bin, by name, size and SHA-256, from js/build.mjs) are fetched from GitHub at
 * the build's commit, checked against those hashes and kept on the card. The screens service sees them as soon as
 * they're there: loadFirmware gives it a map that fills in. What loadFirmware works out from each image (its model,
 * version, MD5...) comes with the hashes, worked out by the same code when the firmware was built.
 */
import type { FirmwareFile } from '../../../../src/server/screens/firmware-files.js';
import { loadFirmware as fromFiles, type FirmwareImage } from '../../../../src/server/screens/firmware.js';
import { createHash } from '../node/crypto.js';
import { existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from '../node/fs.js';

export * from '../../../../src/server/screens/firmware.js';

interface Manifest {
  commit: string | null;
  files: { name: string; size: number; sha256: string }[];
  images: (Omit<FirmwareImage, 'data' | 'boot'> & { file: string; boot: string | null })[];
}

declare const __RAPTHOOKER_SCREEN_FIRMWARE__: Manifest;
declare const __RAPTHOOKER_VERSION__: string;

const MANIFEST = __RAPTHOOKER_SCREEN_FIRMWARE__;
const DIR = '/sd/rapthooker-screen-firmware';
const REPO = 'roguecode/RaptHooker';
/** After the hub has started, and again after a failure. */
const FIRST_MS = 30_000;
const RETRY_MS = 30 * 60_000;

const live = new Map<string, FirmwareImage>();
let started = false;

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** This build's files that are on the card, checked. */
function onCard(): Set<string> {
  const out = new Set<string>();
  for (const f of MANIFEST.files) {
    const path = `${DIR}/${f.name}`;
    try {
      if (!existsSync(path)) continue;
      const data = readFileSync(path) as Buffer;
      if (data.length === f.size && sha256(data) === f.sha256) out.add(f.name);
    } catch {}
  }
  return out;
}

/** A file from the card when it's needed (setting a screen up, updating one), rather than kept in memory. */
const read = (name: string): Buffer => readFileSync(`${DIR}/${name}`) as Buffer;

function refresh(): Set<string> {
  const files = onCard();
  live.clear();
  for (const { file, boot, ...image } of MANIFEST.images) {
    if (!files.has(file)) continue;
    const bootFile = boot && files.has(boot) ? boot : null;
    live.set(
      image.model,
      Object.defineProperties({ ...image } as FirmwareImage, {
        data: { get: () => read(file), enumerable: true },
        boot: { get: () => (bootFile ? read(bootFile) : null), enumerable: true },
      }),
    );
  }
  return files;
}

/** Room left on the card after the screen firmware: the hub's data comes first. */
const RESERVE_BYTES = 64 * 1024 * 1024;

async function fetchMissing(): Promise<void> {
  const have = refresh();
  const missing = MANIFEST.files.filter((f) => !have.has(f.name));
  if (!missing.length) return;
  if (!MANIFEST.commit) {
    console.warn('[screens] no screen firmware on the card, and this build has no commit to fetch it from');
    return;
  }
  const fs = statfsSync('/sd');
  const needed = missing.reduce((a, f) => a + f.size, 0);
  if (fs.bavail * fs.bsize < needed + RESERVE_BYTES) {
    console.warn('[screens] not enough room on the card for the screen firmware');
    return;
  }
  mkdirSync(DIR, { recursive: true });
  for (const f of missing) {
    const url = `https://raw.githubusercontent.com/${REPO}/${MANIFEST.commit}/firmware/screen/bin/${f.name}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': `RaptHooker/${__RAPTHOOKER_VERSION__} (+https://github.com/${REPO})` },
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${f.name}`);
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length !== f.size || sha256(data) !== f.sha256)
      throw new Error(`${f.name} from GitHub isn't the one this firmware was built with`);
    // In /sd/tmp, which is emptied at every start, until it's whole.
    const tmp = `/sd/tmp/screen-${f.name}`;
    writeFileSync(tmp, data);
    renameSync(tmp, `${DIR}/${f.name}`);
    console.log(`[screens] fetched ${f.name} (${data.length} bytes)`);
  }
  refresh();
}

function start(): void {
  if (started) return;
  started = true;
  const attempt = (): void => {
    fetchMissing().then(
      () => console.log(`[screens] firmware for ${[...live.keys()].join(', ') || 'no screens'}`),
      (err: unknown) => {
        console.warn(`[screens] couldn't fetch the screen firmware: ${(err as Error).message}; trying again later`);
        setTimeout(attempt, RETRY_MS);
      },
    );
  };
  setTimeout(attempt, FIRST_MS);
}

/** The firmware for each model: from `files` as on a Pi, or (the hub's own) a map that fills in from the card. */
export function loadFirmware(files?: FirmwareFile[]): Map<string, FirmwareImage> {
  if (files) return fromFiles(files);
  start();
  return live;
}
