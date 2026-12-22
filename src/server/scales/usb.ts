import { parseScaleCode, type UsbStatus } from '@rapthooker/shared';
import type { ScaleUsbId } from '@rapthooker/shared';
import type { FlashRegion, UsbBoard } from '../screens/usb/types.js';

/**
 * What setting a scale up over the hub's USB needs (EsptoolFlasher does it all; MockScaleUsb pretends to in mock mode).
 * One board at a time: the set-up job never overlaps calls.
 */
export interface ScaleUsb {
  readonly name: string;
  status(): Promise<UsbStatus>;
  /** Asks the board what it is (it restarts afterwards). */
  identify(port: string): Promise<UsbBoard>;
  /** Writes the regions for this chip and checks them, then restarts the board. */
  write(
    port: string,
    regions: FlashRegion[],
    onProgress: (percent: number) => void,
    opts: { chip: string; after: 'hard_reset' },
  ): Promise<void>;
  /** Asks the boards on these ports a line, without restarting them; returns what each answered after `prefix`. */
  ask(ports: string[], query: string, prefix: string): Promise<Map<string, string>>;
  /** Sends a line and passes each line the board prints to `onLine` until it returns true or `ms` runs out. */
  exchange(port: string, line: string, ms: number, onLine: (line: string) => boolean): Promise<boolean>;
}

/** The scales that answered "?RBSCALE" (the firmware answers with a line "RBSCALE-ID {json}"), by port. */
export function parseScaleIds(answers: Map<string, string>): Map<string, ScaleUsbId> {
  const out = new Map<string, ScaleUsbId>();
  for (const [port, text] of answers) {
    try {
      const d = JSON.parse(text) as Record<string, unknown>;
      if (typeof d.id !== 'string' || !/^[0-9a-f]{12}$/.test(d.id)) continue;
      const str = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : '');
      out.set(port, {
        id: d.id,
        model: str('model'),
        firmware: str('fw'),
        name: str('name'),
        hub: str('hub'),
        claimed: d.claimed === true,
        state: str('state'),
        ip: str('ip') || null,
        api: typeof d.api === 'number' && Number.isInteger(d.api) ? d.api : null,
        code: parseScaleCode(str('code')),
      });
    } catch {}
  }
  return out;
}

/** Which scales are on these ports. */
export async function whoisScales(usb: ScaleUsb, ports: string[]): Promise<Map<string, ScaleUsbId>> {
  if (!ports.length) return new Map();
  return parseScaleIds(await usb.ask(ports, '?RBSCALE', 'RBSCALE-ID '));
}
