import { z } from 'zod';
import type { UsbBoardId, UsbStatus, WifiStatus } from './screens.js';

/**
 * RogueBrew Scales: an ESP32 (on the RogueBrew Scale board, or a SuperMini) weighing up to four platforms (a CO2
 * cylinder, a keg) with load cells, on its own firmware (SCALE_FIRMWARE_REPO, whose releases carry the images for each
 * board). The hub sets one up and each platform becomes a device of kind "scale": the scale pushes
 * what it logs (the gross weight on the platform, once a minute) and what it notices (pours, refills, leaks...) to the
 * hub's report address, and the hub keeps its readings like any other device's.
 *
 * Like a Laser Level's distance, what's stored is what was measured (grams on the platform): how much is in the
 * container comes from the platform's settings when it's shown, or from those of the keg that was on it then (kegs.ts).
 */

/** Device addresses of a scale's platforms ("SCALE:3C84279A1B2C:0"): never confused with a Bluetooth address. */
export const SCALE_PREFIX = 'SCALE:';

/** What the scale's firmware calls itself (/api/info `firmware`). */
export const SCALE_FIRMWARE = 'roguebrew-scale';

/** The scale's firmware on GitHub: its README is the scale's own documentation, and its releases have the images. */
export const SCALE_FIRMWARE_REPO = 'roguecode/RogueBrewScaleFirmware';

/** Where scales push what they log and notice (with the key the hub gave each). */
export const SCALE_REPORT_PATH = '/api/scales/report';

/** Platforms a scale can weigh. */
export const MAX_PLATFORMS = 4;

export const isScaleAddress = (address: string): boolean => address.trim().toUpperCase().startsWith(SCALE_PREFIX);

/** A platform's device address: the scale's id (its MAC address) and the platform's number on it (0-3). */
export const scaleAddress = (boardId: string, index: number): string => `${SCALE_PREFIX}${boardId.toUpperCase()}:${index}`;

/** A platform's device id ("SCALE:3C84279A1B2C:0" → "scale-3c84279a1b2c-0"). Never changes. */
export const scaleDeviceId = (boardId: string, index: number): string => `scale-${boardId.toLowerCase()}-${index}`;

/** The scale and platform a device address is for, or null if it isn't a platform's. */
export function parseScaleAddress(address: string): { board: string; index: number } | null {
  const m = /^SCALE:([0-9A-F]{12}):([0-3])$/.exec(address.trim().toUpperCase());
  return m ? { board: m[1]!.toLowerCase(), index: Number(m[2]) } : null;
}

/** The hotspot a scale opens when it isn't on a network: named after the last three bytes of its MAC address. */
export const scaleHotspot = (boardId: string): string => `RogueBrew-Scale-${boardId.slice(-6).toUpperCase()}`;

export const isScaleHotspot = (ssid: string): boolean => /^RogueBrew-Scale-[0-9A-F]{6}$/i.test(ssid.trim());

/** What a scale's setup code is made of: no 0, O, 1, I or L to mix up. */
export const SCALE_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const SCALE_CODE_LENGTH = 10;

/**
 * A scale's setup code, from what was typed or what its label's QR code says (`WIFI:T:WPA;S:<hotspot>;P:<code>;;`), in
 * upper case; null if it isn't one. Spaces and dashes between its characters don't count. The code is on the scale's
 * label: its setup hotspot's password, and what lets a hub take it over.
 */
export function parseScaleCode(text: string): string | null {
  let s = text.trim();
  if (/^WIFI:/i.test(s)) s = /(?:^WIFI:|;)P:((?:\\.|[^;\\])*)/i.exec(s)?.[1]?.replace(/\\(.)/g, '$1') ?? '';
  s = s.replace(/[\s-]/g, '').toUpperCase();
  return s.length === SCALE_CODE_LENGTH && [...s].every((c) => SCALE_CODE_CHARS.includes(c)) ? s : null;
}

/** A scale's name on the network (rb-scale-9a1b2c.local). */
export const scaleHostname = (boardId: string): string => `rb-scale-${boardId.slice(-6).toLowerCase()}`;

/** What's on a platform: a CO2 cylinder, a keg (shown as a volume), or anything else. */
export type ContainerKind = 'co2' | 'keg' | 'other';

export const CONTAINER_KINDS: readonly ContainerKind[] = ['co2', 'keg', 'other'];

/**
 * A platform's settings. The scale keeps them (it works out pours, low and leaks itself) and the hub keeps a copy to
 * show the readings by, refreshed whenever the scale says its settings changed.
 */
export interface ScalePlatform {
  /** The scale's id (12 hex digits). */
  board: string;
  /** Its number on the scale (0-3). */
  index: number;
  container: ContainerKind;
  /** The empty container (cylinder or keg), g. */
  emptyG: number;
  /** What it holds when full, g (0: not known). */
  capacityG: number;
  /** Of what's in a keg, g per ml. */
  density: number;
  /** "Low" below this % full. */
  lowPct: number;
  /** A CO2 cylinder losing this many g an hour while nothing's happening is leaking (0: off). */
  leakGph: number;
  /** A drop of at least this much from a keg is a pour, g. */
  pourMinG: number;
  /**
   * Kegs: a pour of this much or less (g) is a small one. It purged the line for the pour after it, or topped up the
   * one before (0: off).
   */
  purgeMaxG: number;
  /** Kegs: how soon (s) after a pour the next must start to go with it. */
  purgeGapS: number;
  /** Kegs: the most one drink can come to, however many pours it takes, ml. Null: its firmware doesn't have it. */
  drinkMaxMl: number | null;
  /** The load cells have been calibrated (until they are, there's no weight). */
  calibrated: boolean;
}

export const DEFAULT_PLATFORM: Omit<ScalePlatform, 'board' | 'index'> = {
  container: 'co2',
  emptyG: 0,
  capacityG: 0,
  density: 1.01,
  lowPct: 15,
  leakGph: 25,
  pourMinG: 40,
  purgeMaxG: 100,
  purgeGapS: 60,
  drinkMaxMl: null,
  calibrated: false,
};

/** A platform as the scale last said it was. */
export interface ScaleLive {
  /** When the scale said so. */
  at: number;
  /** Its load cells are answering, and it's calibrated. */
  ok: boolean;
  /** Not moving. */
  stable: boolean;
  /** Nothing (or next to nothing) is on it. */
  removed: boolean;
  /** The HX711 isn't answering, or reads flat out. */
  fault: boolean;
  low: boolean;
  empty: boolean;
  /** Losing gas faster than its leak setting. */
  leak: boolean;
  /** g an hour it's been losing while settled (over an hour or two), or null until the scale knows. */
  lossRate: number | null;
  /** g on the platform just then. */
  grossG: number | null;
  /** Today so far (since the scale's daily summary). */
  day: { since: number | null; usedG: number; pours: number | null } | null;
}

/** What a scale noticed, kept by the hub and shown on the platform's page. */
export type ScaleEventKind =
  | 'pour'
  | 'refill'
  | 'removed'
  | 'placed'
  | 'low'
  | 'low_cleared'
  | 'empty'
  | 'leak'
  | 'leak_cleared'
  | 'fault'
  | 'fault_cleared'
  | 'keg_up'
  | 'keg_empty';

export const SCALE_EVENT_KINDS: readonly ScaleEventKind[] = [
  'pour',
  'refill',
  'removed',
  'placed',
  'low',
  'low_cleared',
  'empty',
  'leak',
  'leak_cleared',
  'fault',
  'fault_cleared',
  'keg_up',
  'keg_empty',
];

export interface ScaleEvent {
  id: number;
  pillId: string;
  /** Unix time, ms. */
  at: number;
  kind: ScaleEventKind;
  /** What the scale sent with it (grams, ml...): see the firmware's docs/webhooks.md (SCALE_FIRMWARE_REPO). */
  data: Record<string, unknown>;
}

/** When the drink a pour was part of began (unix time, s), as the scale says. Null for anything else, or older firmware. */
export function drinkOf(event: Pick<ScaleEvent, 'kind' | 'data'>): number | null {
  const at = event.kind === 'pour' ? event.data.drink : null;
  return typeof at === 'number' && at > 1_600_000_000 ? at : null;
}

export type ScaleState = 'online' | 'late' | 'offline' | 'unknown';

/** A platform on a scale, as the scale's own settings have it. */
export interface ScaleBoardPlatform {
  index: number;
  enabled: boolean;
  name: string;
  container: ContainerKind;
  calibrated: boolean;
  /** The HX711's data and clock pins. */
  dt: number;
  sck: number;
  /** The hub's device for it, if it has one. */
  pillId: string | null;
}

/** A scale the hub has set up (the ESP32, with its platforms). */
export interface ScaleBoard {
  /** Its MAC address, 12 lower-case hex digits. */
  id: string;
  name: string;
  model: string;
  /** Its firmware version. */
  firmware: string | null;
  hostname: string;
  ip: string | null;
  createdAt: number;
  /** When it last reported, or answered the hub. */
  lastSeenAt: number | null;
  state: ScaleState;
  rssi: number | null;
  /** Its clock is set (it only logs readings once it is). */
  clockValid: boolean | null;
  /** Passing on what it hears over Bluetooth to the hub. */
  relay: { enabled: boolean; heard: number; sent: number; lastError: string } | null;
  platforms: ScaleBoardPlatform[];
  /** Newer firmware the scale says it can update itself to (from its firmware's releases on GitHub), or null. */
  update: string | null;
  /** It's offered pre-releases (betas) of its firmware too. */
  betas: boolean;
  /** Updating itself. */
  updating: boolean;
  /** Its firmware can update itself (HTTP API level 2 on); null until the hub has heard which it runs. */
  selfUpdates: boolean | null;
  /** What went wrong the last time the hub talked to it. */
  error: string | null;
}

/** A scale on the network (mDNS) this hub hasn't got. */
export interface FoundScale {
  id: string;
  model: string;
  firmware: string;
  api: number;
  ip: string;
  hostname: string;
  /** Another hub has it: taking it over needs its setup code, or its BOOT button pressed. */
  claimed: boolean;
  hub: string;
}

/** A scale's setup hotspot the hub's Wi-Fi can see. */
export interface ScaleHotspot {
  ssid: string;
  bssid: string;
  /** Percent. */
  signal: number;
  channel: number;
  seenAt: number;
  /** It has a password, the scale's setup code (firmware with setup codes; older firmware's is open). */
  secure: boolean;
  /** The hub has the scale's setup code already (one it set up before). */
  codeKnown: boolean;
}

export type ScaleSetupStep = 'hotspot' | 'identify' | 'download' | 'install' | 'restart' | 'wifi' | 'back' | 'find' | 'button' | 'done';

export const SCALE_SETUP_STEPS: Record<'wifi' | 'usb' | 'lan', readonly ScaleSetupStep[]> = {
  wifi: ['hotspot', 'identify', 'wifi', 'back', 'find', 'done'],
  usb: ['identify', 'download', 'install', 'restart', 'wifi', 'find', 'done'],
  lan: ['identify', 'button', 'done'],
};

/** Why a set-up failed, for the app to say in its own words. `detail` has the specifics. */
export type ScaleSetupError =
  | 'busy'
  | 'no-wifi-control'
  | 'hotspot-failed'
  | 'not-a-scale'
  | 'unreachable'
  | 'claimed'
  | 'wrong-password'
  | 'network-not-found'
  | 'no-address'
  | 'wifi-failed'
  | 'not-found'
  | 'no-password'
  | 'no-usb'
  | 'usb-failed'
  | 'usb-busy'
  | 'wrong-board'
  /** More than one board the firmware supports has this chip: `boards` lists them, to set it up again as one. */
  | 'choose-board'
  /** The hub has no firmware for the board: it couldn't get any from GitHub, and has none kept from before. */
  | 'no-firmware'
  | 'no-restart'
  | 'button-timeout'
  /** The scale needs its setup code (another hub has it, or it has a password, or its hotspot has one). */
  | 'need-code'
  /** That isn't its setup code (`retryIn`: once wrong ones are slowed down). */
  | 'wrong-code'
  /** Too many wrong setup codes: it won't look at another for `retryIn` seconds. */
  | 'code-wait'
  | 'failed';

export interface ScaleSetupProgress {
  id: string;
  /** From its hotspot, over the hub's USB, or on the network already. */
  via: 'wifi' | 'usb' | 'lan';
  /** The hotspot, USB port or address it started from. */
  target: string;
  step: ScaleSetupStep;
  state: 'running' | 'done' | 'failed';
  error: ScaleSetupError | null;
  detail: string | null;
  /** The scale, once it's saved. */
  boardId: string | null;
  /** The hub got back on its own network (false only if something is badly wrong). */
  hubBack: boolean;
  startedAt: number;
  updatedAt: number;
  steps: { step: ScaleSetupStep; at: number }[];
  /** How far a long step has got (installing over USB), else null. */
  percent: number | null;
  /** The boards it could be, when it couldn't tell which (`choose-board`), else null. */
  boards: { model: string; name: string }[] | null;
  /**
   * While it waits for someone at the scale to say yes (step `button`): how they can. `button` is a short press of BOOT,
   * `code` the request again with its setup code. Null otherwise.
   */
  confirm: ScaleConfirm[] | null;
  /** Steps of its kind it leaves out: over USB, a board that runs the scale's firmware already isn't flashed. */
  skipped: ScaleSetupStep[];
  /** A wrong setup code (`wrong-code`, `code-wait`): seconds before the scale looks at another, else null. */
  retryIn: number | null;
  /** Set up over USB: its setup code, for its label (only the owner sees set-ups). Null otherwise. */
  code: string | null;
}

/** How someone at a scale can say yes to a hub taking it over (the firmware's `adopt.confirm`). */
export type ScaleConfirm = 'code' | 'button';

/**
 * A scale on one of the hub's USB ports, as it answers "?RBSCALE". `api`: its firmware's HTTP API level, if it says.
 * `code`: its setup code (firmware with them; USB is the only way to read it).
 */
export type ScaleUsbId = UsbBoardId & { state: string; ip: string | null; api: number | null; code: string | null };

/** What the hub can ask a scale over USB (firmware API level 3 on): open its setup hotspot, or a factory reset. */
export type ScaleUsbCommand = 'hotspot' | 'factory-reset';

/** What the Add device dialog's scale tab needs. */
export interface ScalesInfo {
  boards: ScaleBoard[];
  /** On the network, not this hub's. */
  found: FoundScale[];
  hotspots: ScaleHotspot[];
  scannedAt: number | null;
  /** The hub's own Wi-Fi (its network name only for the owner). */
  wifi: WifiStatus;
  /** Only for the owner: how a set-up is going. */
  setup: ScaleSetupProgress | null;
  /**
   * The newest scale firmware the hub knows it can put on a board over USB (from its last look at the firmware's
   * releases, or what it downloaded before), or null.
   */
  firmware: string | null;
  /** Why there's none, when there isn't (GitHub couldn't be reached, or has none to give), else null. */
  firmwareProblem: string | null;
}

export interface ScaleUsbStatus extends UsbStatus {
  /** Ports where a scale answered, by path. */
  scales: Record<string, ScaleUsbId>;
}

/** How much is in a container from the weight on its platform: g, % full and (a keg's) litres. */
export function platformValues(
  weightG: number | null | undefined,
  p: Pick<ScalePlatform, 'container' | 'emptyG' | 'capacityG' | 'density'>,
): { contents: number; fill: number | null; volume: number | null } | null {
  if (weightG === null || weightG === undefined || !Number.isFinite(weightG)) return null;
  const contents = Math.round((weightG - p.emptyG) * 10) / 10;
  const fill = p.capacityG > 0 ? Math.round((contents / p.capacityG) * 1000) / 10 : null;
  const volume = p.container === 'keg' && p.density > 0 ? Math.round((contents / p.density / 1000) * 1000) / 1000 : null;
  return { contents, fill, volume };
}

/**
 * platformValues as they're shown: never less than empty. A keg that weighs less than its type says would be: their
 * weights are a few hundred grams out.
 */
export function platformLevels(
  weightG: number | null | undefined,
  p: Pick<ScalePlatform, 'container' | 'emptyG' | 'capacityG' | 'density'>,
): ReturnType<typeof platformValues> {
  const v = platformValues(weightG, p);
  if (!v || v.contents > 0) return v;
  return { contents: 0, fill: v.fill === null ? null : 0, volume: v.volume === null ? null : 0 };
}

export const containerKindSchema = z.enum(['co2', 'keg', 'other']);

/** Changing a platform's settings (sent on to the scale). */
export const scalePlatformPatchSchema = z.object({
  container: containerKindSchema.optional(),
  emptyG: z.number().min(0).max(500_000).optional(),
  capacityG: z.number().min(0).max(500_000).optional(),
  density: z.number().min(0.5).max(2).optional(),
  lowPct: z.number().min(0).max(100).optional(),
  leakGph: z.number().min(0).max(5000).optional(),
  pourMinG: z.number().min(5).max(5000).optional(),
  purgeMaxG: z.number().min(0).max(5000).optional(),
  purgeGapS: z.number().int().min(5).max(600).optional(),
  drinkMaxMl: z.number().min(100).max(5000).optional(),
  /** It's another keg (or cylinder) than the one that was on, which is empty (it keeps the settings it had). */
  endKeg: z.boolean().optional(),
});
export type ScalePlatformPatch = z.infer<typeof scalePlatformPatchSchema>;

/** Zeroing and calibrating, done by the scale over a couple of seconds of readings. */
export const scaleOpSchema = z.object({
  op: z.enum(['tare', 'calibrate', 'empty', 'full', 'cancel']),
  /** Calibrate: what's on the platform, g. */
  mass: z.number().positive().max(500_000).optional(),
  /** Empty or full: it's a different keg (or cylinder) from the one that's on, which ends as it was. */
  endKeg: z.boolean().optional(),
});
export type ScaleOp = z.infer<typeof scaleOpSchema>;

export const scaleBoardPatchSchema = z.object({
  name: z.string().trim().min(1).max(31).optional(),
  relay: z.boolean().optional(),
  /** Offer it pre-releases (betas) of its firmware too. */
  betas: z.boolean().optional(),
  /** Platforms to turn on or off (and their pins); turning one on adds a device for it. */
  platforms: z
    .array(
      z.object({
        index: z
          .number()
          .int()
          .min(0)
          .max(MAX_PLATFORMS - 1),
        enabled: z.boolean(),
        name: z.string().trim().min(1).max(31).optional(),
        dt: z.number().int().min(0).max(48).optional(),
        sck: z.number().int().min(0).max(48).optional(),
      }),
    )
    .max(MAX_PLATFORMS)
    .optional(),
});
export type ScaleBoardPatch = z.infer<typeof scaleBoardPatchSchema>;

/** A scale's setup code as typed, or what its label's QR code says (parseScaleCode). */
const scaleCodeInput = z
  .string()
  .max(200)
  .refine((s) => parseScaleCode(s) !== null, "that isn't a setup code: 10 letters and digits")
  .optional();

export const scaleSetupSchema = z.discriminatedUnion('via', [
  z.object({
    via: z.literal('wifi'),
    hotspot: z.string().trim().min(1).max(32),
    ssid: z.string().min(1).max(32),
    /** Blank: the hub's own, when the scale joins the hub's network. */
    password: z.string().max(64).default(''),
    name: z.string().trim().max(31).default(''),
    /** Its setup code: its hotspot's password (the hub's copy, for a scale it has set up before, if not given). */
    code: scaleCodeInput,
  }),
  z.object({
    via: z.literal('usb'),
    port: z.string().trim().min(1).max(200),
    ssid: z.string().min(1).max(32),
    password: z.string().max(64).default(''),
    name: z.string().trim().max(31).default(''),
    /** The board it is (a firmware model, "rbscale-a"), when the hub can't tell by its chip (`choose-board`). */
    model: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{1,40}$/)
      .optional(),
  }),
  z.object({
    via: z.literal('lan'),
    /** Its address on the network (an IP address or name, with a port if it's not 80). */
    address: z.string().trim().min(1).max(260),
    name: z.string().trim().max(31).default(''),
    /** Its setup code: takes it over at once, even from another hub. Without it, someone presses BOOT on it. */
    code: scaleCodeInput,
  }),
]);
export type ScaleSetupInput = z.infer<typeof scaleSetupSchema>;

/** Asking a scale on the hub's USB to open its setup hotspot, or to do a factory reset (with its id, from "?RBSCALE"). */
export const scaleUsbCommandSchema = z.discriminatedUnion('command', [
  z.object({ command: z.literal('hotspot'), port: z.string().trim().min(1).max(200) }),
  z.object({
    command: z.literal('factory-reset'),
    port: z.string().trim().min(1).max(200),
    id: z.string().regex(/^[0-9a-f]{12}$/),
  }),
]);
export type ScaleUsbCommandInput = z.infer<typeof scaleUsbCommandSchema>;

const num = z.number().nullable().optional();

/** One platform in what a scale reports (the firmware's hub link: the per-scale JSON). */
export const scaleReportPlatformSchema = z
  .object({
    index: z
      .number()
      .int()
      .min(0)
      .max(MAX_PLATFORMS - 1),
    name: z.string().max(64).optional(),
    kind: z.string().max(16).optional(),
    ok: z.boolean().optional(),
    calibrated: z.boolean().optional(),
    stable: z.boolean().optional(),
    removed: z.boolean().optional(),
    fault: z.boolean().optional(),
    gross_g: num,
    contents_g: num,
    container_g: num,
    capacity_g: num,
    percent: num,
    low: z.boolean().optional(),
    empty: z.boolean().optional(),
    leak: z.boolean().optional(),
    loss_g_per_h: num,
    density: num,
    day: z
      .object({ since: z.number().optional(), used_g: num, pours: z.number().optional() })
      .partial()
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

/** What a scale pushes to the hub (the firmware's hub link). Fields only get added. */
export const scaleReportSchema = z
  .object({
    schema: z.number().int(),
    event: z.string().min(1).max(32),
    id: z.string().max(80).optional(),
    /** An event's own id, the same in the scale's log (/api/events): firmware with the "event-id" feature. */
    event_id: z.string().min(1).max(120).optional(),
    time: z.number().int().min(0),
    test: z.boolean().optional(),
    device: z
      .object({
        id: z.string().regex(/^[0-9a-f]{12}$/),
        name: z.string().max(64).optional(),
        model: z.string().max(64).optional(),
        fw: z.string().max(32).optional(),
        api: z.number().int().optional(),
        hostname: z.string().max(64).optional(),
        ip: z.string().max(64).optional(),
        rssi: z.number().optional(),
        uptime_s: z.number().optional(),
        hub: z.string().max(80).optional(),
        cfg: z.string().max(16).optional(),
        /** Changes whenever one of its kegs does (firmware with the "kegs" feature): the `rev` of its /api/kegs. */
        kegs: z.string().max(16).optional(),
        /** Newer firmware it can update itself to (firmware api 2 on), or null. */
        update: z.string().max(32).nullable().optional(),
      })
      .passthrough(),
    scale: z
      .number()
      .int()
      .min(0)
      .max(MAX_PLATFORMS - 1)
      .optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    scales: z.array(scaleReportPlatformSchema).max(MAX_PLATFORMS).optional(),
  })
  .passthrough();
export type ScaleReport = z.infer<typeof scaleReportSchema>;

/** A `log` report's records: the averages the scale logged, at whole multiples of its interval. */
export const scaleLogRecordsSchema = z.object({
  interval: z.number().int().positive().optional(),
  records: z
    .array(
      z.object({
        index: z
          .number()
          .int()
          .min(0)
          .max(MAX_PLATFORMS - 1),
        t: z.number().int().positive(),
        g: z.number(),
      }),
    )
    .max(64),
});
