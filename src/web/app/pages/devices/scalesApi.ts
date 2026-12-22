import type {
  FoundScale,
  ScaleBoard,
  ScaleBoardPatch,
  ScaleEvent,
  ScaleHotspot,
  ScaleOp,
  ScalePlatform,
  ScalePlatformPatch,
  ScaleSetupError,
  ScaleSetupInput,
  ScaleSetupProgress,
  ScaleSetupStep,
  ScalesInfo,
  ScaleUsbCommandInput,
  ScaleUsbStatus,
} from '@rapthooker/shared';
import { http } from '../../api';
import { tk } from '../../i18n';

const id = (s: string) => encodeURIComponent(s);

/** A platform as the scale has it this moment, while it's being zeroed or calibrated (routes/scales.ts). */
export interface PlatformStatus {
  platform: {
    i: number;
    present?: boolean;
    calibrated?: boolean;
    gross?: number | null;
    net?: number | null;
    stable?: boolean;
    op?: string | null;
    /** Waiting for the reading to settle before it takes its readings (firmware 1.0.1 and later). */
    opSettling?: boolean;
    opProgress?: number;
    last?: { ok: boolean; msg: string; ago: number; id: number };
  } | null;
}

export const scalesApi = {
  info: () => http.get<ScalesInfo>('/api/scales'),
  /** Looks for scales in setup mode now (and keeps looking for a while). */
  scan: () => http.post<{ hotspots: ScaleHotspot[]; scannedAt: number }>('/api/scales/scan'),
  discover: () => http.post<{ found: FoundScale[] }>('/api/scales/discover'),
  usb: () => http.get<ScaleUsbStatus>('/api/scales/usb'),
  setup: (input: ScaleSetupInput) => http.post<ScaleSetupProgress>('/api/scales/setup', input),
  /** A scale on the hub's USB: opens its setup hotspot (for 15 minutes), or a factory reset (with its id). */
  usbCommand: (input: ScaleUsbCommandInput) => http.post<{ ok: true; ssid?: string; minutes?: number }>('/api/scales/usb/command', input),
  forget: (setupId: string) => http.del(`/api/scales/setup/${id(setupId)}`),
  patch: (scaleId: string, patch: ScaleBoardPatch) => http.patch<ScaleBoard>(`/api/scales/${id(scaleId)}`, patch),
  remove: (scaleId: string) => http.del(`/api/scales/${id(scaleId)}`),
  identify: (scaleId: string) => http.post(`/api/scales/${id(scaleId)}/identify`),
  reboot: (scaleId: string) => http.post(`/api/scales/${id(scaleId)}/reboot`),
  /** Has the scale look for newer firmware (it updates itself); the scale, with what it found. */
  check: (scaleId: string) => http.post<ScaleBoard>(`/api/scales/${id(scaleId)}/check`),
  /** Has the scale update itself to what it found, and waits for it to come back on it. */
  update: (scaleId: string) => http.post<ScaleBoard>(`/api/scales/${id(scaleId)}/update`),
  patchPlatform: (pillId: string, patch: ScalePlatformPatch) => http.patch<ScalePlatform>(`/api/pills/${id(pillId)}/scale`, patch),
  op: (pillId: string, op: ScaleOp) => http.post(`/api/pills/${id(pillId)}/scale/op`, op),
  status: (pillId: string) => http.get<PlatformStatus>(`/api/pills/${id(pillId)}/scale/status`),
  events: (pillId: string, limit = 50) => http.get<ScaleEvent[]>(`/api/pills/${id(pillId)}/scale/events?limit=${limit}`),
};

/** Words for setting a scale up, marked with tk: show them with t(). */

export const SCALE_STEP_LABELS: Record<ScaleSetupStep, string> = {
  hotspot: tk("Joining the scale's Wi-Fi"),
  identify: tk('Checking it is a RogueBrew Scale'),
  download: tk('Getting the firmware for it'),
  install: tk('Putting the firmware on it'),
  restart: tk('Waiting for it to start'),
  wifi: tk('Getting it onto your Wi-Fi'),
  back: tk("Back on the hub's network"),
  find: tk('Finding it on your network'),
  button: tk('Waiting for a yes at the scale'),
  done: tk('Done'),
};

export const SCALE_SETUP_ERRORS: Record<ScaleSetupError, string> = {
  busy: tk("The hub's Wi-Fi is busy setting something else up. Wait for it to finish."),
  'no-wifi-control': tk(
    "The hub can't switch Wi-Fi networks. Set the scale up over USB, or from its own page, then add it from your network.",
  ),
  'hotspot-failed': tk(
    "The hub couldn't join the scale's Wi-Fi. Check its setup code. To open its Wi-Fi again, unplug the scale and plug it back in three times (a few seconds unplugged each time) or hold its BOOT button for 3 seconds, then try again.",
  ),
  'not-a-scale': tk("That isn't a RogueBrew Scale."),
  unreachable: tk("The scale didn't answer. Check it's on and on the same network, and try again."),
  claimed: tk('Another hub has this scale. Take it over with its setup code, or set it up over USB.'),
  'wrong-password': tk('Wrong Wi-Fi password.'),
  'network-not-found': tk("The scale can't see that network: it only uses 2.4 GHz Wi-Fi."),
  'no-address': tk('The scale joined the network but got no address from it.'),
  'wifi-failed': tk("The scale couldn't join the network."),
  'not-found': tk("The scale joined the network, but the hub can't find it there. Check the network reaches this hub."),
  'no-password': tk("Enter the Wi-Fi password: the hub doesn't know it."),
  'no-usb': tk("This hub can't set boards up over USB."),
  'usb-failed': tk("The hub couldn't put the firmware on the board."),
  'usb-busy': tk('Something else is using that USB port.'),
  'wrong-board': tk("The scale firmware isn't for that board."),
  'choose-board': tk('Which board is it? The scale firmware is for more than one board with that chip.'),
  'no-firmware': tk(
    "The hub couldn't get the scale firmware from GitHub, and hasn't got a copy from before. A board that runs the scale firmware already can still be set up over USB.",
  ),
  'no-restart': tk("The board didn't start its new firmware. Press its RESET button (or unplug it and plug it back in), then try again."),
  'button-timeout': tk('Nobody pressed the BOOT button on the scale in time.'),
  'need-code': tk("Enter the scale's setup code: it's on the label on the scale. Another hub has it, or it has a password."),
  'wrong-code': tk("That isn't the scale's setup code."),
  'code-wait': tk('Too many wrong setup codes: the scale waits a while before it looks at another.'),
  failed: tk('Setting up the scale failed.'),
};
