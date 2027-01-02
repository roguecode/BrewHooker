import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../log.js';

/** What the hub can have its computer do. */
export type PowerAction = 'power-off' | 'reboot';

/** The hub asks for it by creating this file in the data folder; rapthooker-power.path notices it. */
export const POWER_REQUEST_FILE = 'power-request';
/** The root helper's path unit, installed by deploy/pi/setup.d/45-power.sh. */
const PATH_UNIT = '/etc/systemd/system/rapthooker-power.path';
/** A new id each time the computer starts. The helper ignores a request with another: one left over mustn't do it again. */
const BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';
/** How long the helper has to take the request, which it does at once. */
const PICKUP_MS = 10_000;
const CHECK_MS = 100;

export interface PowerSwitchOptions {
  pathUnit?: string;
  bootIdFile?: string;
  pickupMs?: number;
}

/** Powers off or reboots the computer the hub runs on, through the root helper (deploy/pi/power.sh): the service itself can't. */
export class PowerSwitch {
  private readonly request: string;
  private asking: { action: PowerAction; taken: Promise<boolean> } | null = null;

  constructor(
    dataDir: string,
    private readonly log: Logger,
    private readonly opts: PowerSwitchOptions = {},
  ) {
    this.request = join(dataDir, POWER_REQUEST_FILE);
  }

  /** The helper is installed and watches this hub's data folder. */
  get available(): boolean {
    try {
      return readFileSync(this.opts.pathUnit ?? PATH_UNIT, 'utf8').includes(this.request);
    } catch {
      return false;
    }
  }

  /** Takes back a request nothing took, so it can't happen later. */
  withdraw(): void {
    rmSync(this.request, { force: true });
  }

  /** Asks for it: true once the helper has taken the request, false (with nothing left behind) if it doesn't. */
  ask(action: PowerAction): Promise<boolean> {
    // Pressed twice, it's the one request; the other button meanwhile has come too late.
    if (this.asking) return this.asking.action === action ? this.asking.taken : Promise.resolve(false);
    const taken = this.send(action).finally(() => (this.asking = null));
    this.asking = { action, taken };
    return taken;
  }

  private async send(action: PowerAction): Promise<boolean> {
    try {
      const boot = readFileSync(this.opts.bootIdFile ?? BOOT_ID_FILE, 'utf8').trim();
      writeFileSync(`${this.request}.tmp`, JSON.stringify({ action, requestedAt: Date.now(), boot }));
      renameSync(`${this.request}.tmp`, this.request);
      const until = performance.now() + (this.opts.pickupMs ?? PICKUP_MS);
      while (existsSync(this.request)) {
        if (performance.now() >= until) {
          this.withdraw();
          this.log.warn({ action }, 'nothing picked up the request (is rapthooker-power.path running?)');
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, CHECK_MS));
      }
    } catch (err) {
      this.log.error({ action, err: err instanceof Error ? err.message : String(err) }, "couldn't ask the computer to power off or reboot");
      return false;
    }
    this.log.warn(action === 'reboot' ? 'rebooting, as asked for in the app' : 'powering off, as asked for in the app');
    return true;
  }
}
