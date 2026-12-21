import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCALE_FIRMWARE_REPO } from '@rapthooker/shared';
import type { Logger } from '../log.js';
import { compareVersions, parseVersion, REPO, type Release } from '../updates.js';
import {
  parseFirmwareJson,
  parseManifest,
  scaleFirmwareProblems,
  type ScaleBoardFirmware,
  type ScaleFirmwareImage,
  type ScaleFirmwareRelease,
} from './firmware.js';

/**
 * Where the hub gets the firmware it puts on a board over USB: the firmware's releases on GitHub (kept in the data
 * folder once downloaded, so a later set-up works without the internet), a folder of images (RAPTHOOKER_SCALE_FIRMWARE,
 * for developing the firmware), or pretend images (mock mode: MockScaleFirmware in simulator.ts).
 */
export interface ScaleFirmwareSource {
  /** Where it gets firmware from, for the log. */
  readonly name: string;
  /** The newest firmware it knows it can put on a board (from its last look, or what it has kept), without asking anyone. */
  latest(): ScaleFirmwareRelease | null;
  /** Looks for newer firmware (on GitHub at most every few hours, unless `force`), then as latest(). Never throws. */
  refresh(force?: boolean): Promise<ScaleFirmwareRelease | null>;
  /** Why it has no firmware, if it hasn't (what went wrong the last time it looked). */
  problem(): string | null;
  /** A board's firmware, checked. Throws ScaleFirmwareError if it can't be had. */
  get(model: string): Promise<ScaleFirmwareImage>;
}

export class ScaleFirmwareError extends Error {}

/** None (a hub that doesn't set boards up over USB: tests'). */
export class NoScaleFirmware implements ScaleFirmwareSource {
  readonly name = 'none';
  latest(): null {
    return null;
  }
  async refresh(): Promise<null> {
    return null;
  }
  problem(): string {
    return 'This hub has no scale firmware';
  }
  async get(): Promise<never> {
    throw new ScaleFirmwareError('This hub has no scale firmware');
  }
}

/** Every release of the scale firmware, newest first (pre-releases too, which /releases/latest skips). */
export const SCALE_RELEASES_API = `https://api.github.com/repos/${SCALE_FIRMWARE_REPO}/releases?per_page=30`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How often the hub looks for newer scale firmware (and only when someone's adding a scale). */
const CHECK_EVERY_MS = 6 * HOUR;
/** After a failed look, the next one that isn't asked for. */
const RETRY_MS = HOUR;
const LIST_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 90_000;
/** Bigger than any image a board's flash could take. */
const MAX_DOWNLOAD = 8 * 1024 * 1024;
/** Versions kept in the data folder. */
const KEEP_VERSIONS = 3;
const CHECK_FILE = 'check.json';
const RELEASE_FILE = 'firmware.json';

/** A release on GitHub with what the hub needs of its files. */
export type GitHubRelease = Omit<Release, 'assets'> & { assets?: { name?: string; browser_download_url?: string }[] };

/**
 * The release a hub sets boards up with: the newest that has a firmware.json and isn't a draft. A full release if there
 * is one; a pre-release only when there's none.
 */
export function pickScaleRelease(list: GitHubRelease[]): GitHubRelease | null {
  const usable = list.filter(
    (r) =>
      r &&
      !r.draft &&
      typeof r.tag_name === 'string' &&
      parseVersion(r.tag_name) !== null &&
      r.assets?.some((a) => a?.name === RELEASE_FILE && typeof a.browser_download_url === 'string'),
  );
  const stable = usable.filter((r) => !isPre(r));
  const pool = stable.length ? stable : usable;
  let best: GitHubRelease | null = null;
  for (const r of pool) if (!best || (compareVersions(r.tag_name!, best.tag_name!) ?? 0) > 0) best = r;
  return best;
}

const isPre = (r: GitHubRelease) => r.prerelease === true || (parseVersion(r.tag_name ?? '')?.pre.length ?? 0) > 0;

/** What the hub kept of its last look at GitHub. */
interface SavedCheck {
  checkedAt: number;
  nextAt: number;
  error: string | null;
  release: ScaleFirmwareRelease | null;
  /** The release's files: name → where to download it. */
  assets: Record<string, string>;
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
};

const newestFirst = (a: string, b: string) => compareVersions(b, a) ?? 0;

/** What went wrong asking GitHub, in words: it didn't answer, or something else. */
function githubError(err: unknown): string {
  const { name, message } = err as Error;
  if (name === 'TimeoutError' || name === 'AbortError') return "GitHub didn't answer in time. Try again later.";
  // fetch() itself failing (no network, no DNS) is a TypeError.
  if (name === 'TypeError') return "Couldn't reach GitHub. Is the hub online? Try again later.";
  return message;
}

/**
 * The scale firmware's releases on GitHub, and the hub's copies of what it downloaded from them
 * (<dataDir>/scale-firmware/<version>/: firmware.json, and each board's <model>.bin and <model>.boot.bin).
 */
export class GitHubScaleFirmware implements ScaleFirmwareSource {
  readonly name = `GitHub (${SCALE_FIRMWARE_REPO})`;
  private saved: SavedCheck | null;
  private checking: Promise<void> | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(
    /** Where it keeps what it downloaded, and its last look. */
    private readonly dir: string,
    private readonly opts: { version: string; log: Logger; fetch?: typeof fetch; now?: () => number },
  ) {
    this.fetchFn = opts.fetch ?? ((...args) => fetch(...args));
    this.now = opts.now ?? Date.now;
    this.saved = this.readCheck();
  }

  latest(): ScaleFirmwareRelease | null {
    return this.saved?.release ?? this.newestKept();
  }

  problem(): string | null {
    return this.saved?.error ?? null;
  }

  async refresh(force = false): Promise<ScaleFirmwareRelease | null> {
    const now = this.now();
    const s = this.saved;
    // A clock that jumped back would otherwise put the next look far off.
    const due = force || !s || now >= s.nextAt || s.nextAt - now > 2 * CHECK_EVERY_MS;
    if (due) {
      this.checking ??= this.check().finally(() => (this.checking = null));
      await this.checking;
    }
    return this.latest();
  }

  async get(model: string): Promise<ScaleFirmwareImage> {
    let why: string | null = null;
    const release = this.saved?.release ?? null;
    const board = release?.boards.find((b) => b.model === model);
    if (release && board) {
      const kept = this.readKept(release.version, board);
      if (kept) return kept;
      try {
        return await this.download(release, board);
      } catch (err) {
        why = (err as Error).message;
        this.opts.log.warn({ model, version: release.version, err: why }, "couldn't download scale firmware");
      }
    }
    const kept = this.newestKeptImage(model);
    if (kept) {
      if (why) this.opts.log.info({ model, version: kept.board.version }, 'using scale firmware downloaded before');
      return kept;
    }
    throw new ScaleFirmwareError(
      why ??
        (release
          ? `The scale firmware ${release.version} has nothing for the ${model} board`
          : (this.saved?.error ?? 'The hub has no scale firmware yet')),
    );
  }

  // ---- GitHub

  private ask(url: string, accept: string, timeoutMs: number): Promise<Response> {
    return this.fetchFn(url, {
      headers: {
        Accept: accept,
        'User-Agent': `RaptHooker/${this.opts.version} (+https://github.com/${REPO})`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async check(): Promise<void> {
    const now = this.now();
    const previous = this.saved;
    const failed = (error: string, retryMs = RETRY_MS): SavedCheck => ({
      checkedAt: now,
      nextAt: now + retryMs,
      error,
      // What was found before stays on offer: the files may well be kept already.
      release: previous?.release ?? null,
      assets: previous?.assets ?? {},
    });
    let next: SavedCheck;
    try {
      const res = await this.ask(SCALE_RELEASES_API, 'application/vnd.github+json', LIST_TIMEOUT_MS);
      if (res.status === 404) {
        // GitHub answers 404 for a repository it won't show (a private one) as for one that isn't there: with no
        // releases at all, it answers an empty list.
        next = {
          checkedAt: now,
          nextAt: now + CHECK_EVERY_MS,
          error: `GitHub won't show the scale firmware's releases (${SCALE_FIRMWARE_REPO} isn't public), so the hub can't download firmware for a new board. A board that runs the scale firmware already can still be set up over USB.`,
          release: null,
          assets: {},
        };
      } else if (res.status === 403 || res.status === 429) {
        next = failed('GitHub is limiting how often it can be asked. Try again in an hour.');
      } else if (!res.ok) {
        next = failed(`GitHub answered ${res.status}. Try again later.`);
      } else {
        const list = (await res.json()) as unknown;
        const pick = Array.isArray(list) ? pickScaleRelease(list as GitHubRelease[]) : null;
        if (!pick) {
          next = {
            checkedAt: now,
            nextAt: now + CHECK_EVERY_MS,
            error: 'No release of the scale firmware has been published yet.',
            release: null,
            assets: {},
          };
        } else {
          const assets: Record<string, string> = {};
          for (const a of pick.assets ?? []) if (a?.name && a.browser_download_url) assets[a.name] = a.browser_download_url;
          const json = await this.fetchFile(assets[RELEASE_FILE]!, 'application/json', 1024 * 1024);
          let parsed: ScaleFirmwareRelease | null = null;
          try {
            parsed = parseFirmwareJson(JSON.parse(json.toString('utf8')));
          } catch {}
          const tag = pick.tag_name!;
          if (!parsed || !parsed.boards.length || (compareVersions(parsed.version, tag) ?? 1) !== 0) {
            next = failed(`The scale firmware's release ${tag} has no firmware.json the hub can use.`, CHECK_EVERY_MS);
          } else {
            const release = { ...parsed, tag, beta: isPre(pick) };
            next = { checkedAt: now, nextAt: now + CHECK_EVERY_MS, error: null, release, assets };
            if (previous?.release?.version !== release.version)
              this.opts.log.info({ version: release.version, boards: release.boards.map((b) => b.model) }, 'found scale firmware');
          }
        }
      }
    } catch (err) {
      this.opts.log.debug({ err: (err as Error).message }, 'looking for scale firmware failed');
      next = failed(githubError(err));
    }
    this.saved = next;
    this.writeFile(CHECK_FILE, Buffer.from(JSON.stringify(next)));
  }

  /** A file from a release. */
  private async fetchFile(url: string, accept: string, max = MAX_DOWNLOAD): Promise<Buffer> {
    const res = await this.ask(url, accept, DOWNLOAD_TIMEOUT_MS);
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url.split('/').pop()}`);
    const length = Number(res.headers.get('content-length'));
    if (Number.isFinite(length) && length > max) throw new Error(`${url.split('/').pop()} is too big`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > max) throw new Error(`${url.split('/').pop()} is too big`);
    return data;
  }

  /** Downloads a board's firmware from the release, checks it and keeps it. */
  private async download(release: ScaleFirmwareRelease, board: ScaleBoardFirmware): Promise<ScaleFirmwareImage> {
    const assets = this.saved?.assets ?? {};
    for (const file of [board.file, board.boot.file])
      if (!assets[file]) throw new Error(`The scale firmware's release ${release.tag ?? release.version} has no ${file}`);
    let data: Buffer;
    let boot: Buffer;
    try {
      data = await this.fetchFile(assets[board.file]!, 'application/octet-stream');
      boot = await this.fetchFile(assets[board.boot.file]!, 'application/octet-stream');
    } catch (err) {
      throw new Error(githubError(err), { cause: err });
    }
    const problems = scaleFirmwareProblems(board, data, boot);
    if (problems.length) throw new Error(`The firmware downloaded from GitHub didn't pass its checks (${problems[0]})`);
    this.keep(release, board, data, boot);
    this.opts.log.info({ model: board.model, version: board.version }, 'downloaded scale firmware');
    return { board, data, boot };
  }

  // ---- what it keeps

  private writeFile(rel: string, data: Buffer): void {
    try {
      const file = join(this.dir, rel);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(`${file}.tmp`, data);
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      this.opts.log.warn({ err: (err as Error).message, file: rel }, "couldn't keep scale firmware");
    }
  }

  private keep(release: ScaleFirmwareRelease, board: ScaleBoardFirmware, data: Buffer, boot: Buffer): void {
    const v = release.version;
    this.writeFile(join(v, board.file), data);
    this.writeFile(join(v, board.boot.file), boot);
    // firmware.json last: a version folder counts once it has one.
    this.writeFile(join(v, RELEASE_FILE), Buffer.from(JSON.stringify(release)));
    for (const old of this.keptVersions().slice(KEEP_VERSIONS)) {
      if (old === v) continue;
      try {
        rmSync(join(this.dir, old), { recursive: true, force: true });
      } catch {}
    }
  }

  private readCheck(): SavedCheck | null {
    const raw = readJson(join(this.dir, CHECK_FILE)) as Partial<SavedCheck> | null;
    if (!raw || typeof raw.checkedAt !== 'number' || typeof raw.nextAt !== 'number') return null;
    const release = raw.release ? parseFirmwareJson(raw.release) : null;
    const assets: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.assets ?? {})) if (typeof v === 'string') assets[k] = v;
    return { checkedAt: raw.checkedAt, nextAt: raw.nextAt, error: typeof raw.error === 'string' ? raw.error : null, release, assets };
  }

  /** The versions it has a folder of, newest first. */
  private keptVersions(): string[] {
    try {
      return readdirSync(this.dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && parseVersion(d.name) !== null && !d.name.startsWith('v'))
        .map((d) => d.name)
        .sort(newestFirst);
    } catch {
      return [];
    }
  }

  private keptRelease(version: string): ScaleFirmwareRelease | null {
    const r = parseFirmwareJson(readJson(join(this.dir, version, RELEASE_FILE)));
    return r && r.version === version ? r : null;
  }

  /** The newest release it has firmware for some board of. */
  private newestKept(): ScaleFirmwareRelease | null {
    for (const v of this.keptVersions()) {
      const r = this.keptRelease(v);
      const boards = r?.boards.filter((b) => existsSync(join(this.dir, v, b.file)) && existsSync(join(this.dir, v, b.boot.file)));
      if (r && boards?.length) return { ...r, boards };
    }
    return null;
  }

  /** A board's firmware it kept, if it's all there and still passes its checks. */
  private readKept(version: string, board: ScaleBoardFirmware): ScaleFirmwareImage | null {
    try {
      const data = readFileSync(join(this.dir, version, board.file));
      const boot = readFileSync(join(this.dir, version, board.boot.file));
      return scaleFirmwareProblems(board, data, boot).length ? null : { board, data, boot };
    } catch {
      return null;
    }
  }

  private newestKeptImage(model: string): ScaleFirmwareImage | null {
    for (const v of this.keptVersions()) {
      const board = this.keptRelease(v)?.boards.find((b) => b.model === model);
      const image = board ? this.readKept(v, board) : null;
      if (image) return image;
    }
    return null;
  }
}

/**
 * Firmware from a folder (RAPTHOOKER_SCALE_FIRMWARE: a firmware checkout's bin/, with <model>.bin, <model>.boot.bin
 * and <model>.json for each board), for trying firmware out before it's released. Read afresh every time.
 */
export class FolderScaleFirmware implements ScaleFirmwareSource {
  readonly name: string;

  constructor(private readonly dir: string) {
    this.name = `folder ${dir}`;
  }

  private boards(): ScaleBoardFirmware[] {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((f) => f.endsWith('.json') && f !== RELEASE_FILE);
    } catch {
      return [];
    }
    const out: ScaleBoardFirmware[] = [];
    for (const name of names) {
      const m = parseManifest(readJson(join(this.dir, name)));
      if (m && !out.some((b) => b.model === m.model) && existsSync(join(this.dir, m.file)) && existsSync(join(this.dir, m.boot.file)))
        out.push(m);
    }
    return out;
  }

  latest(): ScaleFirmwareRelease | null {
    const boards = this.boards();
    if (!boards.length) return null;
    const version = boards.map((b) => b.version).sort(newestFirst)[0]!;
    return { version, api: Math.max(...boards.map((b) => b.api)), tag: null, beta: (parseVersion(version)?.pre.length ?? 0) > 0, boards };
  }

  async refresh(): Promise<ScaleFirmwareRelease | null> {
    return this.latest();
  }

  problem(): string | null {
    return this.boards().length ? null : `There's no scale firmware in ${this.dir} (RAPTHOOKER_SCALE_FIRMWARE)`;
  }

  async get(model: string): Promise<ScaleFirmwareImage> {
    const board = this.boards().find((b) => b.model === model);
    if (!board) throw new ScaleFirmwareError(`There's no firmware for the ${model} board in ${this.dir}`);
    const data = readFileSync(join(this.dir, board.file));
    const boot = readFileSync(join(this.dir, board.boot.file));
    const problems = scaleFirmwareProblems(board, data, boot);
    if (problems.length) throw new ScaleFirmwareError(`The firmware in ${this.dir} didn't pass its checks (${problems[0]})`);
    return { board, data, boot };
  }
}
