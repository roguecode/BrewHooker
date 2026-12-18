/**
 * The ESP32 hub's updater: what deploy/pi/update.sh is to a Pi. src/server/updates.ts asks for an update the same way
 * on both (it writes <dataDir>/update-request and reads <dataDir>/update-status.json), so the hub's own code is the
 * same. Here the release's firmware for this board is downloaded into the other app slot (main/js_ota.c) and the board
 * restarts into it. The new firmware is on trial until the hub runs on it; if it never does, the board goes back to
 * the firmware before, which says so in the status. Either way the data on the card is what any release can use.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from '../node/fs.js';
import { hubApp } from '../node/fastify.js';
import { UPDATER_DIR, dataDir } from '../setup.js';
import { firmwareName } from './platform.js';

declare const __RAPTHOOKER_VERSION__: string | undefined;

const VERSION = typeof __RAPTHOOKER_VERSION__ === 'string' ? __RAPTHOOKER_VERSION__ : '0.0.0';
const REPO = 'roguecode/BrewHooker';
const INSTALLING = `${UPDATER_DIR}/installing.json`;
/** How long the hub has run before a firmware on trial is kept. */
const SETTLE_MS = 60_000;

interface Installing {
  version: string;
  from: string;
  /** The app slot the update was installed from: still running it after the restart means the board went back. */
  slot?: string;
  requestedAt: number;
}

function readJson<T>(file: string): T | null {
  try {
    return existsSync(file) ? (JSON.parse(String(readFileSync(file, 'utf8'))) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(value));
  renameSync(`${file}.tmp`, file);
}

const dir = dataDir();
const REQUEST = `${dir}/update-request`;
const STATUS = `${dir}/update-status.json`;

function status(ok: boolean, version: string | null, from: string | null, error: string | null = null): void {
  try {
    writeJson(STATUS, { ok, version, from, at: Date.now(), error });
  } catch (err) {
    console.error("[updater] couldn't write the update status", (err as Error).message);
  }
}

/** The download address of this board's firmware in the release, or why there isn't one. */
async function firmwareUrl(version: string): Promise<string> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/v${version}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `RaptHooker/${VERSION} (+https://github.com/${REPO})`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) throw new Error(`There's no BrewHooker ${version} on GitHub.`);
  if (!res.ok) throw new Error(`GitHub answered ${res.status}. Try again later.`);
  const release = (await res.json()) as { assets?: { name?: string; browser_download_url?: string }[] };
  const name = firmwareName(version);
  const asset = release.assets?.find((a) => a.name === name);
  if (!asset?.browser_download_url) throw new Error(`BrewHooker ${version} has no firmware for this board (${name}).`);
  return asset.browser_download_url;
}

let busy = false;

async function install(version: string, requestedAt: number): Promise<void> {
  busy = true;
  try {
    const url = await firmwareUrl(version);
    console.log('[updater] installing', { version, from: VERSION });
    writeJson(INSTALLING, { version, from: VERSION, slot: __ota.slot(), requestedAt } satisfies Installing);
    const r = await __ota.install(url);
    if (!r.ok) {
      rmSync(INSTALLING, { force: true });
      status(
        false,
        version,
        VERSION,
        `Couldn't install BrewHooker ${version}: ${r.error ?? 'unknown problem'}. The hub is still on ${VERSION}.`,
      );
      return;
    }
    // As update.sh restarts the service: the hub closes its database, and the board restarts into the new firmware.
    console.log('[updater] restarting into', r.version);
    process.kill(process.pid, 'SIGTERM');
  } catch (err) {
    rmSync(INSTALLING, { force: true });
    status(false, version, VERSION, (err as Error).message);
  } finally {
    busy = false;
  }
}

function poll(): void {
  if (busy || !existsSync(REQUEST)) return;
  const request = readJson<{ version?: unknown; requestedAt?: unknown }>(REQUEST);
  // Taken, as update.sh does: a request still there later was never picked up.
  rmSync(REQUEST, { force: true });
  const version = typeof request?.version === 'string' ? request.version.replace(/^v/, '') : '';
  if (!version) return;
  void install(version, Number(request?.requestedAt) || Date.now());
}

/** Keeps a firmware on trial once the hub answers, and says how an update that restarted the board went. */
function settle(): void {
  const installing = readJson<Installing>(INSTALLING);
  const trial = __ota.state() === 'trial';
  // Still in the slot it was installed from (the new firmware didn't start, or the board restarted before it was kept).
  const wentBack = installing !== null && (installing.slot ? installing.slot === __ota.slot() : installing.version !== VERSION);
  if (installing && wentBack) {
    rmSync(INSTALLING, { force: true });
    status(
      false,
      installing.version,
      installing.from,
      `BrewHooker ${installing.version} didn't start, so the hub went back to ${VERSION}.`,
    );
    return;
  }
  if (!installing && !trial) return;
  const check = async (): Promise<void> => {
    const app = hubApp();
    const res = app ? await app.inject({ url: '/api/state' }) : null;
    if (res?.statusCode !== 200) {
      setTimeout(() => void check(), 30_000);
      return;
    }
    if (trial) __ota.confirm();
    if (installing) {
      rmSync(INSTALLING, { force: true });
      status(true, VERSION, installing.from);
      console.log('[updater] updated', { from: installing.from, to: VERSION });
    }
  };
  setTimeout(() => void check(), SETTLE_MS);
}

mkdirSync(UPDATER_DIR, { recursive: true });
settle();
setInterval(poll, 3000);
