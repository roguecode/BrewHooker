import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../log.js';

/** Where Linux lists its hardware sensors. On a Pi, the firmware's under-voltage alarm is one of them, named rpi_volt. */
export const HWMON_DIR = '/sys/class/hwmon';
/**
 * The dips of the last week, in the data folder, so a restart (or one they caused) doesn't forget them. Not in the
 * database: they're about this Pi and its power supply, and a backup restored onto another Pi shouldn't bring them.
 */
export const POWER_FILE = 'power.json';

const DAY = 86_400_000;
/** The kernel asks the firmware every 2 s; reading every second sees each answer. */
const POLL_MS = 1000;
const KEEP_MS = 7 * DAY;
const MAX_DIPS = 1000;
const SAVE_EVERY_MS = 60_000;
const LOG_EVERY_MS = 10 * 60_000;

export interface PowerStatus {
  /** The Pi's firmware says when its supply is too low (false on anything else, or without the kernel's driver). */
  monitored: boolean;
  /** Too low right now. */
  low: boolean;
  /** How many times it dipped too low in the last day, and the last week. */
  lastDay: number;
  lastWeek: number;
  lastAt: number | null;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The file with the Pi firmware's under-voltage alarm, or null when there isn't one (not a Pi). */
export function findUndervoltageAlarm(dir = HWMON_DIR): string | null {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    try {
      if (readFileSync(join(dir, entry, 'name'), 'utf8').trim() === 'rpi_volt') return join(dir, entry, 'in0_lcrit_alarm');
    } catch {
      // A sensor without a name.
    }
  }
  return null;
}

/**
 * Watches for the Pi's power supply dipping too low (under about 4.63 V). The kernel's raspberrypi-hwmon driver asks
 * the firmware every 2 s whether that happened since it last asked, and shows the answer (1 or 0) in rpi_volt's
 * in0_lcrit_alarm, readable by anyone. A run of 1s counts as one dip. It's the only place left to see it: the driver
 * clears the firmware's flags each time, so `vcgencmd get_throttled` misses them, and the service can't read the kernel's
 * log.
 */
export class PowerMonitor {
  private file: string | null = null;
  private low = false;
  private dips: number[] = [];
  private dirty = false;
  private failures = 0;
  private lastLogAt = 0;
  private unlogged = 0;
  private pollTimer: NodeJS.Timeout | undefined;
  private saveTimer: NodeJS.Timeout | undefined;
  private readonly now: () => number;

  constructor(
    private readonly opts: {
      dataDir: string;
      log: Logger;
      /** Where to look for the sensor (HWMON_DIR). */
      dir?: string;
      now?: () => number;
    },
  ) {
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.pollTimer) return;
    this.file = findUndervoltageAlarm(this.opts.dir);
    if (!this.file) return;
    this.load();
    this.poll();
    this.pollTimer = setInterval(() => this.poll(), POLL_MS);
    this.pollTimer.unref();
    this.saveTimer = setInterval(() => this.save(), SAVE_EVERY_MS);
    this.saveTimer.unref();
  }

  stop(): void {
    clearInterval(this.pollTimer);
    clearInterval(this.saveTimer);
    this.pollTimer = undefined;
    this.saveTimer = undefined;
    this.save();
  }

  /** Reads the alarm once. */
  poll(): void {
    if (!this.file) return;
    let low: boolean;
    try {
      low = readFileSync(this.file, 'utf8').trim() === '1';
      this.failures = 0;
    } catch (err) {
      if (++this.failures === 5) this.opts.log.warn({ err: errorText(err) }, "can't read the Pi's under-voltage alarm");
      return;
    }
    if (low && !this.low) this.dipped(this.now());
    this.low = low;
  }

  status(): PowerStatus {
    const now = this.now();
    const lastDay = this.dips.filter((at) => now - at < DAY).length;
    return {
      monitored: this.file !== null,
      low: this.low,
      lastDay,
      lastWeek: this.dips.filter((at) => now - at < KEEP_MS).length,
      lastAt: this.dips.at(-1) ?? null,
    };
  }

  private dipped(now: number): void {
    this.dips.push(now);
    this.prune(now);
    this.dirty = true;
    // Logged at most every 10 minutes: a weak supply can dip every few seconds.
    if (now - this.lastLogAt < LOG_EVERY_MS) {
      this.unlogged++;
      return;
    }
    this.opts.log.warn(
      { dips: this.unlogged + 1, lastDay: this.status().lastDay },
      "the Pi's power supply dipped too low (under-voltage): use a better power supply",
    );
    this.lastLogAt = now;
    this.unlogged = 0;
  }

  private prune(now: number): void {
    this.dips = this.dips.filter((at) => now - at < KEEP_MS).slice(-MAX_DIPS);
  }

  private load(): void {
    try {
      const saved = JSON.parse(readFileSync(join(this.opts.dataDir, POWER_FILE), 'utf8')) as { dips?: unknown };
      if (Array.isArray(saved.dips)) this.dips = saved.dips.filter((at): at is number => typeof at === 'number' && Number.isFinite(at));
      this.prune(this.now());
    } catch {
      // None yet, or unreadable: start afresh.
    }
  }

  private save(): void {
    if (!this.dirty) return;
    const file = join(this.opts.dataDir, POWER_FILE);
    try {
      writeFileSync(`${file}.partial`, JSON.stringify({ dips: this.dips }));
      renameSync(`${file}.partial`, file);
      this.dirty = false;
    } catch (err) {
      this.opts.log.debug({ err: errorText(err) }, "couldn't save the power supply's dips");
    }
  }
}
