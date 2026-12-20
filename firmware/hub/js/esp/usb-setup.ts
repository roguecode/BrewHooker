/**
 * Setting boards up over the ESP32 hub's USB, in place of esptool (src/server/screens/usb/esptool.ts) when it's bundled
 * for the board: main/usb_serial.c talks to the board's USB-to-serial chip and its boot loader, as esptool does.
 */
import type { UsbBoardId, UsbPort, UsbStatus } from '@rapthooker/shared';
import type { Logger } from '../../../../src/server/log.js';
import { chipFamily, parseWhois } from '../../../../src/server/screens/usb/esptool.js';
import { likelyBoard } from '../../../../src/server/screens/usb/ports.js';
import { UsbError, type FlashRegion, type UsbBoard, type UsbErrorCode, type UsbFlasher } from '../../../../src/server/screens/usb/types.js';

/** How long boards get to answer "?RHSCREEN", as on a Pi. */
const WHOIS_MS = 1500;

const native = (): UsbSerialNatives | null => (typeof __usbSerial === 'undefined' ? null : __usbSerial);

function usbError(err: unknown): UsbError {
  const e = err as { code?: string; message?: string };
  const code: UsbErrorCode = e.code === 'busy' || e.code === 'no-board' ? e.code : 'failed';
  return new UsbError(code, e.message ?? String(err));
}

export class EsptoolFlasher implements UsbFlasher {
  readonly name = 'esp32';

  constructor(
    _python: string,
    private readonly log: Logger,
  ) {}

  async status(): Promise<UsbStatus> {
    return { canSetUp: native() !== null, reason: native() ? null : 'off', esptool: null, ports: await this.ports() };
  }

  async ports(): Promise<UsbPort[]> {
    return (native()?.ports() ?? [])
      .map((p) => ({ path: p.path, name: p.name, vid: p.vid, pid: p.pid, likely: likelyBoard(p.vid, p.pid) }))
      .sort((a, b) => Number(b.likely) - Number(a.likely) || a.path.localeCompare(b.path, 'en', { numeric: true }));
  }

  private usb(): UsbSerialNatives {
    const usb = native();
    if (!usb) throw new UsbError('failed', "This hub doesn't set screens up over USB");
    return usb;
  }

  async identify(port: string): Promise<UsbBoard> {
    const b = await this.usb()
      .identify(port)
      .catch((err: unknown) => {
        throw usbError(err);
      });
    return { chip: chipFamily(b.description), description: b.description, mac: b.mac, flashMb: b.flashMb };
  }

  async write(port: string, regions: FlashRegion[], onProgress: (percent: number) => void): Promise<void> {
    await this.usb()
      .write(
        port,
        regions.map((r) => ({ at: r.at, data: r.data })),
        (percent) => {
          try {
            onProgress(percent);
          } catch {}
        },
      )
      .catch((err: unknown) => {
        throw usbError(err);
      });
    this.log.info({ port, regions: regions.map((x) => `${x.name}@0x${x.at.toString(16)}`) }, 'firmware written over USB');
  }

  async watch(port: string, ms: number, onLine: (line: string) => boolean): Promise<boolean> {
    const usb = native();
    if (!usb) return false;
    return usb
      .watch(port, ms, (text) => {
        try {
          return text.split('\n').some((line) => onLine(line));
        } catch {
          return true;
        }
      })
      .catch((err: unknown) => {
        this.log.warn({ port, err: (err as Error).message }, "couldn't watch the board start");
        return false;
      });
  }

  async whois(ports: string[]): Promise<Map<string, UsbBoardId>> {
    const usb = native();
    // Not while a board is being set up: the ports are asked one after another, after it.
    if (!usb || !ports.length || usb.busy()) return new Map();
    return parseWhois(await usb.whois(ports, WHOIS_MS).catch(() => ''));
  }
}
