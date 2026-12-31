/** Types shared by the server and the web app. All values are stored and sent in SI-ish units: SG, °C and kPa. */

import type { FoundScreen, ScreenDevice, ScreenSetupProgress } from './screens.js';
import type { IspindelHotspot, IspindelSetupProgress } from './ispindel.js';
import type { ServingUnit, Vessel } from './devices.js';
import type { KegContainer } from './kegs.js';
import type { FoundScale, ScaleBoard, ScaleEvent, ScaleHotspot, ScaleLive, ScalePlatform, ScaleSetupProgress } from './scales.js';

export type GravityUnit = 'sg' | 'plato';
export type TemperatureUnit = 'C' | 'F';
/** Pressure is stored and sent in kPa; these are only for showing it. */
export type PressureUnit = 'psi' | 'kPa' | 'bar';

/** How many decimals readings are shown with: gravity in SG and in °P, and temperatures. */
export interface Decimals {
  sg: number;
  plato: number;
  temperature: number;
}

export const DEFAULT_DECIMALS: Decimals = { sg: 4, plato: 1, temperature: 1 };

/**
 * A RAPT Pill (hydrometer and thermometer), a RAPT Bluetooth Thermometer (temperature only), a RAPT Temperature
 * Controller or Fermentation Chamber (temperature only), a RAPT Pressure Controller (pressure and temperature), an
 * iSpindel (a Wi-Fi hydrometer), a Tilt (a Bluetooth hydrometer, experimental), a RAPT Laser Level (how full a keg is,
 * experimental) or a platform on a RogueBrew Scale (what's on it by weight: a CO2 cylinder or a keg).
 */
export type DeviceKind =
  'pill' | 'thermometer' | 'temp-controller' | 'ferm-chamber' | 'pressure-controller' | 'ispindel' | 'tilt' | 'laser-level' | 'scale';

/**
 * One reading from a pill, with the pill's calibration offsets and data choices applied. A thermometer only has a
 * temperature and signal strength: everything a pill measures besides is null. A scale's platform has a weight and no
 * temperature.
 */
export interface Reading {
  /** Unix time in ms. */
  ts: number;
  /** Specific gravity used everywhere (from the pill, or worked out by RaptHooker from the tilt), e.g. 1.0465. */
  gravity: number | null;
  /** °C. Null for a device that doesn't measure it (a scale's platform). */
  temperature: number | null;
  /** Gravity points per day (negative while fermenting) from the pill or RaptHooker, or null when not known yet. */
  velocity: number | null;
  /** Battery state of charge, % (for an iSpindel, estimated from its battery's voltage). */
  battery: number | null;
  /** Battery voltage, V: iSpindels send it. Missing from hubs from before iSpindels. */
  voltage?: number | null;
  /** Signal strength at the hub, dBm (for an iSpindel, its Wi-Fi signal). */
  rssi: number | null;
  /** Angle from vertical, degrees. */
  tilt: number | null;
  /** mm from a RAPT Laser Level down to the beer. Missing from hubs from before Laser Levels. */
  distance?: number | null;
  /** How full the keg under a Laser Level (or the container on a scale) is, %, from `distance` (or `weight`) and its settings. */
  fill?: number | null;
  /** Litres in the keg under a Laser Level (or on a scale), from `distance` (or `weight`) and its settings. */
  volume?: number | null;
  /** kPa above the air around it (gauge), from a RAPT Pressure Controller. Missing from hubs from before them. */
  pressure?: number | null;
  /** g on a scale's platform (the container and what's in it). Missing from hubs from before scales. */
  weight?: number | null;
  /**
   * g in the container on a scale's platform: `weight` less the empty container. For a beer on a scale that keeps count
   * of what's poured, it's what went in less that instead (and `fill` and `volume` go by it), as a load cell wanders.
   */
  contents?: number | null;
  /** Then: what the weight makes it, g and litres. Missing when `contents` and `volume` are by weight. */
  weighed?: number | null;
  weighedVolume?: number | null;
  /** Raw accelerometer values. */
  x: number | null;
  y: number | null;
  z: number | null;
  /** False when the pill doesn't look like it's floating (lying on its side, or a gravity no beer could have). */
  plausible: boolean;
  /** The gravity the pill itself reported (with the offset applied). */
  pillGravity: number | null;
  /** The velocity the pill itself reported. */
  pillVelocity: number | null;
}

export type GravitySource = 'pill' | 'tilt';
export type VelocitySource = 'pill' | 'computed';
export type Smoothing = 'off' | 'light' | 'strong';

/** A tilt calibration point: the pill floating in a liquid of known gravity. */
export interface TiltPoint {
  tilt: number;
  sg: number;
  at: number;
}

/**
 * Where a pill's numbers come from. Every choice defaults to the values the pill sends; RaptHooker's own
 * calculations are opt-in.
 */
export interface PillModel {
  /** 'pill': the gravity the pill sends. 'tilt': worked out by RaptHooker from the tilt, using `tiltPoly`. */
  gravitySource: GravitySource;
  tiltPoints: TiltPoint[];
  /** Coefficients a0..an of sg = a0 + a1·tilt + a2·tilt² …, fitted from `tiltPoints`. */
  tiltPoly: number[] | null;
  /** 'pill': the velocity the pill sends. 'computed': RaptHooker's, from the readings over `velocityHours`. */
  velocitySource: VelocitySource;
  velocityHours: number;
  /** Averages the gravity over the last hour ('light') or four hours ('strong') before it's shown or sent. */
  smoothing: Smoothing;
}

export const DEFAULT_PILL_MODEL: PillModel = {
  gravitySource: 'pill',
  tiltPoints: [],
  tiltPoly: null,
  velocitySource: 'pill',
  velocityHours: 24,
  smoothing: 'off',
};

/** How many readings arrived compared with how many the learned interval says should have. */
export interface CatchRate {
  since: number;
  expected: number;
  received: number;
}

export interface Offsets {
  /** Added to the gravity, in SG (e.g. -0.002). */
  gravity: number;
  /** Added to the temperature, °C. */
  temperature: number;
}

export interface PillInfo {
  firmware: string | null;
  deviceType: string | null;
  payloadVersion: number | null;
}

export interface PillLive {
  /** Last advert of any kind. */
  lastHeardAt: number | null;
  /** Last new reading. */
  lastReadingAt: number | null;
  /** First reading ever recorded. */
  firstReadingAt: number | null;
  online: boolean;
  rssi: number | null;
  /** Learned from the gaps between readings. */
  intervalSec: number | null;
  latest: Reading | null;
  /** RaptHooker's own velocity over the pill's velocity window (whichever source is chosen). */
  computedVelocity: number | null;
  /** Readings received vs expected over the last 24 hours. */
  caught: CatchRate | null;
}

/**
 * A stretch of a device's history left out of its charts (the pill knocked while adding hops, say), with a curve from
 * the readings either side drawn instead. Only what the charts show changes: the readings are kept.
 */
export interface ChartExclusion {
  id: string;
  from: number;
  to: number;
  createdAt: number;
}

export interface Pill {
  id: string;
  kind: DeviceKind;
  /** Bluetooth address, AA:BB:CC:DD:EE:FF, ISPINDEL:<chip id> for an iSpindel, or SCALE:<scale id>:<platform> for a scale's platform. */
  address: string;
  /** The address the RAPT app shows (Bluetooth address with 2 off the last octet); other devices' address. */
  raptId: string;
  name: string;
  color: string;
  createdAt: number;
  /** Archived pills aren't recorded and are hidden from the dashboard. */
  archived: boolean;
  offsets: Offsets;
  model: PillModel;
  /** Position on the dashboard (lowest first). */
  order: number;
  info: PillInfo;
  /** Ranges left out of the charts, oldest first. Always sent by the hub; missing from data saved by older versions. */
  exclusions?: ChartExclusion[];
  /** The keg a RAPT Laser Level sits on (Laser Levels only). */
  vessel?: Vessel;
  /** A Laser Level's (or a keg scale's) own unit for how much is left (shown when "custom" is picked), if it has one. */
  servingUnit?: ServingUnit | null;
  /** What's on a scale's platform, and how it's weighed (scales only). */
  scale?: ScalePlatform;
  /** A scale's platform as the scale last said it was (scales only; null until it's reported since the hub started). */
  scaleLive?: ScaleLive | null;
  /**
   * Whether a RAPT Temperature Controller, Fermentation Chamber or Pressure Controller has a thingName saved (the key
   * itself is never sent).
   */
  hasThingName?: boolean;
  /**
   * Whether that thingName decrypts what the device sends: false when it's another device's, so nothing is recorded.
   * Null until the hub has heard it. Missing from hubs from before this.
   */
  thingNameFits?: boolean | null;
  /**
   * For a RAPT controller/chamber paired with a Pill: record only its built-in probe readings during Pill transmissions.
   * One that turns out to send nothing but its own probe's temperature is recorded as usual.
   */
  probeOnly?: boolean;
  /** The Pill on this hub paired as a RAPT controller/chamber's sensor, when `probeOnly` uses it. */
  linkedPillId?: string | null;
  /** Hydrometers sitting inside this RAPT controller/chamber, shown on its page and combined chart. */
  chamberPillIds?: string[];
  live: PillLive;
  /** The brew running on this pill, if any. */
  brew: Brew | null;
  /** The beer kegged under a Laser Level (or on a keg scale), if any (those only). */
  keg?: Keg | null;
  /** The CO2 cylinder put on a scale's platform, if it was (scales only). */
  cylinder?: Keg | null;
  /** Its scale keeps its own kegs: one kegged up while the scale's off is given to it once it answers. */
  keepsKegs?: boolean;
}

/** A RAPT Pill or Thermometer heard nearby, or an iSpindel posting to the hub, that hasn't been added. */
export interface NearbyPill {
  address: string;
  kind: DeviceKind;
  raptId: string;
  /** The name it gives itself (iSpindels). Missing from hubs from before iSpindels. */
  name?: string | null;
  firstHeardAt: number;
  lastHeardAt: number;
  rssi: number | null;
  latest: Reading | null;
  info: PillInfo;
  /** Latest encrypted `PT B1` manufacturer payload in hex (`5054b1…`), so the browser can match a pasted `thingName`. */
  b1Hex?: string | null;
}

/**
 * A beer kegged up under a RAPT Laser Level or on a scale: what it is (all optional) and when it was kegged and emptied.
 * How much is in it is in litres, worked out from what was measured and the keg it's in. That's the device's keg as set
 * up now while it's on tap, and once it's empty the one it was in.
 *
 * A CO2 cylinder put on a scale is one too (`container.kind` "co2"), with only a name and no litres.
 */
export interface Keg {
  id: string;
  pillId: string;
  name: string;
  style: string;
  /** % */
  abv: number | null;
  /** The brew its details were filled in from, if they were. */
  brewId: string | null;
  keggedAt: number;
  endedAt: number | null;
  createdAt: number;
  /** Litres in it when it was kegged up (the fullest it was in the hours after), or null until there's a reading. */
  startVolume: number | null;
  /** On a scale: g in it then (the beer, or a cylinder's CO2), or null until there's a reading. */
  startContents?: number | null;
  /**
   * On a scale that keeps count of what's poured: what's left (or was, once it's empty), litres and g. It's what went in
   * less everything poured, as the scale works it out. Missing for a keg that goes by its weight.
   */
  leftVolume?: number | null;
  leftContents?: number | null;
  /** When it started going by that: a while after it was kegged up, if the scale's firmware was updated since. */
  leftSince?: number;
  /** On a scale: the keg or cylinder it's in. */
  container?: KegContainer | null;
  /** Under a Laser Level: the keg it's in. */
  vessel?: Vessel;
  /** The scale it's on keeps its own kegs, and hasn't been told of this one (or a change to it) yet. */
  waiting?: boolean;
}

export interface BrewStats {
  /** Manual OG, or the gravity at the start of the brew. */
  og: number | null;
  ogAuto: boolean;
  /**
   * What the pill read at the start of the brew (the automatic OG), even when an OG was typed in: what "Fermentation
   * starts" measures the drop from, as a typed OG can be a few points off the pill. Null until there's a reading (and
   * for brews that ended before this was kept).
   */
  startGravity?: number | null;
  /** Latest gravity (or the last one before the end, once ended). */
  gravity: number | null;
  /**
   * The final gravity: the one typed in, or the pill's just before the cold crash started, or (once the brew has ended
   * or the gravity has settled) the latest. Null until then. The ABV and attenuation are worked out from it.
   */
  fg: number | null;
  fgFrom: FinalGravitySource | null;
  /**
   * The brew's first cold crash that has started, and the pill's gravity just before it (null without a reading before
   * it). Null without one, and for brews that ended before this was kept.
   */
  coldCrash?: { at: number; gravity: number | null } | null;
  /** From the final gravity once there is one, otherwise from the latest. */
  abv: number | null;
  /** Apparent attenuation, %. */
  attenuation: number | null;
  tempMin: number | null;
  tempMax: number | null;
  tempAvg: number | null;
  readings: number;
  firstReadingAt: number | null;
  lastReadingAt: number | null;
  /** Gravity has stopped moving (less than 1 point over 48 hours). */
  stable: boolean;
  /** ABV once there's a final gravity. */
  finalAbv: number | null;
  prediction: BrewPrediction | null;
}

/** Where a brew's final gravity came from. */
export type FinalGravitySource = 'typed' | 'cold_crash' | 'last_reading';

export type BrewStage = 'lag' | 'active' | 'finishing' | 'done';

/** A fermentation curve fitted to the brew's readings so far. */
export interface BrewPrediction {
  stage: BrewStage;
  /** Expected final gravity. */
  fg: number;
  /** When the gravity is expected to be within a point of the final gravity, or null if it can't be told yet. */
  finishAt: number | null;
  confidence: 'low' | 'medium' | 'high';
  fittedAt: number;
}

export type BrewEventKind = 'dry_hop' | 'temp_change' | 'cold_crash' | 'addition' | 'note';

export interface BrewEventInput {
  at: number;
  /**
   * When it ends, for something that lasts a while (a dry hop sitting for days); it can be planned, in the future. Null
   * for a moment. Left out of a change, it stays as it was.
   */
  endAt?: number | null;
  kind: BrewEventKind;
  text: string;
  /** Left off the charts (it stays on the timeline). Left out of a change, it stays as it was. */
  hidden?: boolean;
  /**
   * Notify when it starts and ends, for one planned in a running brew (the start can be in the future too). Left out of
   * a change, it stays as it was.
   */
  remind?: boolean;
}

export interface BrewEvent extends BrewEventInput {
  id: string;
  brewId: string;
  endAt: number | null;
  hidden: boolean;
  remind: boolean;
  /** The alert that noted it on the timeline (a rule's or the brew's own), or null for one you added. */
  alertId?: string | null;
}

export type AbvFormula = 'standard' | 'alternative';

export interface BrewInput {
  name: string;
  style: string;
  notes: string;
  /** Manual original gravity (SG), or null to take it from the readings. */
  og: number | null;
  targetFg: number | null;
}

export interface Brew extends BrewInput {
  id: string;
  pillId: string;
  startedAt: number;
  endedAt: number | null;
  /** Final gravity typed in (SG), or null to take it from the readings. */
  fg: number | null;
  stats: BrewStats;
  events: BrewEvent[];
}

/** A brew's readings by hours since it started, for overlaying brews on one chart. */
export interface BrewCurve {
  brewId: string;
  name: string;
  pillId: string;
  startedAt: number;
  hours: number[];
  gravity: (number | null)[];
  temperature: (number | null)[];
}

/** Columnar history, ready for charting. A gap in the data is a row of nulls. */
export interface History {
  pillId: string;
  from: number;
  to: number;
  /** 0 for raw readings, otherwise the averaging bucket size. */
  bucketMs: number;
  ts: number[];
  /** The gravity in use (the pill's or RaptHooker's, see the pill's model), smoothed if smoothing is on. */
  gravity: (number | null)[];
  temperature: (number | null)[];
  velocity: (number | null)[];
  battery: (number | null)[];
  rssi: (number | null)[];
  tilt: (number | null)[];
  /** mm down to the beer, for a RAPT Laser Level (missing for other devices). */
  distance?: (number | null)[];
  /** kPa (gauge), for a RAPT Pressure Controller (missing for other devices). */
  pressure?: (number | null)[];
  /** g on a scale's platform (missing for other devices). */
  weight?: (number | null)[];
  /** Litres in the keg under a Laser Level or on a scale, by the keg that was there then (missing without one). */
  volume?: (number | null)[];
  /** g in the container on a scale's platform, by the one that was there then (missing for other devices). */
  contents?: (number | null)[];
  /** What the weight makes it, g and litres, when `contents` and `volume` go by the pours of any of the kegs. */
  weighed?: (number | null)[];
  weighedVolume?: (number | null)[];
  /** And then: true where they do. */
  byPours?: (boolean | null)[];
  /** True where the pill didn't look like it was floating (for a bucket: every reading in it). */
  implausible: (boolean | null)[];
  /** The pill's own gravity, when the gravity above is RaptHooker's or smoothed. */
  pillGravity?: (number | null)[];
  /** The pill's own velocity, when the velocity above is RaptHooker's. */
  pillVelocity?: (number | null)[];
}

export type HttpMethod = 'POST' | 'PUT' | 'PATCH' | 'GET';
export type BodyFormat = 'json' | 'form' | 'text' | 'none';

export interface WebhookHeader {
  name: string;
  value: string;
}

export interface WebhookInput {
  name: string;
  enabled: boolean;
  preset: string;
  url: string;
  method: HttpMethod;
  headers: WebhookHeader[];
  bodyFormat: BodyFormat;
  body: string;
  /** How often each pill's latest reading is sent, minutes. */
  intervalMin: number;
  /** 'all' includes pills added later. */
  pillIds: string[] | 'all';
  onlyDuringBrew: boolean;
  /** Don't resend a reading that has already been sent. */
  onlyNewReadings: boolean;
  gravityUnit: GravityUnit;
  temperatureUnit: TemperatureUnit;
  timeoutSec: number;
  /** Don't send readings from a pill that doesn't look like it's floating. */
  skipImplausible: boolean;
  /** Send every pill in one request: `body` is rendered for each pill and joined into `{{items}}` in `batchBody`. */
  batch: boolean;
  batchBody: string;
  /** Only send when the gravity has moved at least this many points (0.001 SG) since the last send… */
  minChangeGravity: number | null;
  /** …or the temperature by at least this many °C… */
  minChangeTemp: number | null;
  /** …but send anyway when nothing has been sent for this long, minutes. */
  maxSilenceMin: number | null;
  /** Nothing is sent until then. */
  pausedUntil: number | null;
  /** After the destination has been unreachable, send the readings it missed (one per interval), oldest first. */
  catchUp: boolean;
}

/** The newer webhook options, as given to webhooks saved before they existed. */
export const DEFAULT_WEBHOOK_OPTIONS = {
  skipImplausible: true,
  batch: false,
  batchBody: '',
  minChangeGravity: null,
  minChangeTemp: null,
  maxSilenceMin: null,
  pausedUntil: null,
  catchUp: false,
} satisfies Partial<WebhookInput>;

/** The file written by "Export webhooks". */
export interface WebhookExport {
  app: 'rapthooker';
  kind: 'webhooks';
  version: 1;
  exportedAt: number;
  webhooks: WebhookInput[];
}

export type TokenScope = 'read' | 'relay' | 'ispindel';

/** A key for scripts (read-only API), a Bluetooth relay (posting adverts) or iSpindels (posting readings). */
export interface ApiToken {
  id: string;
  name: string;
  scope: TokenScope;
  createdAt: number;
  lastUsedAt: number | null;
  /** The last 4 characters, to tell tokens apart. */
  hint: string;
}

/** Returned once, when the token is created. */
export interface ApiTokenCreated extends ApiToken {
  token: string;
}

export interface WebhookPillStatus {
  pillId: string;
  lastSentAt: number | null;
  lastOk: boolean | null;
  nextAt: number | null;
  /** Why the pill's latest reading is being held back on purpose (looks wrong, hasn't changed enough...). */
  skipped?: string | null;
}

export interface WebhookStatus {
  lastAt: number | null;
  lastOk: boolean | null;
  lastHttpStatus: number | null;
  lastError: string | null;
  sent24h: number;
  failed24h: number;
  pills: WebhookPillStatus[];
}

export interface Webhook extends WebhookInput {
  id: string;
  createdAt: number;
  updatedAt: number;
  /** True when secrets (URL, headers, body) are hidden from a viewer. */
  masked: boolean;
  status: WebhookStatus;
}

export interface WebhookDelivery {
  id: number;
  webhookId: string;
  pillId: string | null;
  at: number;
  ok: boolean;
  status: number | null;
  durationMs: number;
  method: string;
  url: string;
  requestBody: string | null;
  responseBody: string | null;
  error: string | null;
  test: boolean;
}

export interface RenderedRequest {
  method: HttpMethod;
  url: string;
  headers: WebhookHeader[];
  body: string | null;
  contentType: string | null;
  /** Problems found while rendering (unknown variables, invalid JSON...). */
  warnings: string[];
}

/**
 * `velocity_slow` and `velocity_fast` compare how fast the gravity is dropping (points per day, so the reading's
 * velocity with its sign turned round: 12 while the velocity is −12) with the threshold. In a running brew they wait
 * until the gravity is 2 points below where the pill started it.
 *
 * `fermentation_started`, `attenuation_reached` and `brew_day` are steps in a brew: they only watch a running brew and
 * go off once in it (see ONCE_PER_BREW).
 */
export type AlertKind =
  | 'temp_above'
  | 'temp_below'
  | 'gravity_below'
  | 'gravity_stable'
  | 'velocity_slow'
  | 'velocity_fast'
  | 'fermentation_started'
  | 'attenuation_reached'
  | 'brew_day'
  | 'battery_below'
  | 'offline'
  /** A keg or CO2 cylinder (on a scale, or under a Laser Level) is less full than the threshold, %. */
  | 'fill_below'
  /** A cylinder on a scale is losing more than the threshold, g an hour, while nothing's going on. */
  | 'leak_rate';

export interface AlertRuleInput {
  name: string;
  enabled: boolean;
  pillIds: string[] | 'all';
  kind: AlertKind;
  /**
   * °C, SG, %, gravity points (stable, and dropped from the start for fermentation_started), points per day dropped
   * (velocity), days (brew_day) or minutes (offline), depending on the kind.
   */
  threshold: number;
  /** Window for 'gravity_stable', hours. */
  hours: number;
  onlyDuringBrew: boolean;
  /** Minimum time between notifications for the same pill, minutes. */
  cooldownMin: number;
  /** Where notifications go: channel ids, BROWSER_PUSH for browser notifications, or 'all'. */
  channelIds: string[] | 'all';
  /** What to do, put before what happened in the notification ("Add the dry hops"). Empty (or left out) for nothing. */
  message?: string;
  /** Also note it on the running brew's timeline when it goes off. Left out: no. */
  addToTimeline?: boolean;
}

/** An alert for one brew: it watches that brew's pill while the brew runs, and goes with the brew. */
export type BrewAlertInput = Omit<AlertRuleInput, 'pillIds' | 'onlyDuringBrew'>;

export interface BrewAlert extends BrewAlertInput {
  id: string;
  brewId: string;
  createdAt: number;
  /** Going off now. */
  active: boolean;
  /** When it last went off (and notified), or null. */
  lastFiredAt: number | null;
  /**
   * The gravity a velocity alert is waiting for before it can go off (2 points below where the pill started the brew),
   * or null when it isn't waiting. Worked out while it runs, never saved.
   */
  waitingForGravity: number | null;
}

/** A planned event in a brew profile, timed from the brew's start. */
export interface ProfileEvent {
  /** From the brew's start, ms. */
  offset: number;
  /** When it ends, from the brew's start (ms), or null for a moment. */
  endOffset: number | null;
  kind: BrewEventKind;
  text: string;
  remind: boolean;
}

/** Alerts and planned events to add to a brew when it starts (like a RAPT Pill profile). */
export interface BrewProfileInput {
  name: string;
  notes: string;
  alerts: BrewAlertInput[];
  events: ProfileEvent[];
}

export interface BrewProfile extends BrewProfileInput {
  id: string;
  createdAt: number;
}

/** The channel id for browser (web push) notifications. */
export const BROWSER_PUSH = 'push';

export type ChannelKind = 'ntfy' | 'pushover' | 'telegram' | 'discord' | 'email';

export interface ChannelInput {
  name: string;
  kind: ChannelKind;
  enabled: boolean;
  /** Settings for the kind, see CHANNEL_KINDS. */
  config: Record<string, string>;
}

export interface Channel extends ChannelInput {
  id: string;
  createdAt: number;
  /** True when secret settings are hidden from a viewer. */
  masked: boolean;
  lastAt: number | null;
  lastOk: boolean | null;
  lastError: string | null;
}

export interface AlertRule extends AlertRuleInput {
  id: string;
  createdAt: number;
  /** Pills the rule is currently firing for. */
  active: string[];
  /**
   * Pills a velocity rule is waiting on before it can go off for them, by id: the gravity each has to reach first (2
   * points below where it started its brew). Worked out while it runs, never saved.
   */
  waitingForGravity: Record<string, number>;
}

export interface AlertEvent {
  id: number;
  ruleId: string;
  ruleName: string;
  pillId: string;
  at: number;
  kind: 'fired' | 'resolved';
  message: string;
  value: number | null;
  /**
   * When an alert that went off was acknowledged, or null while it waits to be (it's acknowledged by itself when its
   * brew ends or its device is removed). Always null for one that cleared, which needs nothing.
   */
  ackedAt: number | null;
  /** The brew it went off in, or null (none was running, or an older version recorded it). */
  brewId: string | null;
  /** Left off the charts: by the eye next to its note on a brew's timeline, or by deleting the note. */
  hidden?: boolean;
}

export interface Session {
  role: 'owner' | 'viewer';
  user: string;
  via: 'tailscale' | 'pin' | 'localhost' | 'lan' | 'token';
  secure: boolean;
  pinSet: boolean;
}

/** 'off': the hub's own Bluetooth is switched off (relays still pass on what they hear). */
export type BleState = 'starting' | 'scanning' | 'error' | 'unavailable' | 'mock' | 'off';

/**
 * 'passive': the adapter only listens, with the kernel filtering for RAPT adverts (kinder to the Pi's Wi-Fi).
 * 'active': ordinary discovery, used when passive scanning isn't available.
 */
export type ScanMode = 'passive' | 'active';

export interface BleStatus {
  state: BleState;
  /** The first adapter in use. */
  adapter: string | null;
  adapters: string[];
  mode: ScanMode | null;
  /** Why active scanning is used although passive was wanted (e.g. BlueZ experimental features are off). */
  modeReason?: string | null;
  error: string | null;
  lastAdvertAt: number | null;
  /** When the hub last had the Bluetooth adapter reset because it looked stuck (null: never). */
  lastResetAt?: number | null;
  /**
   * Where Bluetooth was switched off (state 'off'): in the hub settings, or in the config file (`bluetooth.enabled`,
   * for a machine without Bluetooth), which the hub settings can't switch back on.
   */
  offBy?: 'settings' | 'config' | null;
  since: number;
  /** Relays (e.g. an ESP32) that have posted adverts recently. */
  relays: RelayStatus[];
}

export interface RelayStatus {
  name: string;
  lastAt: number;
  adverts: number;
}

/** A device heard in a Bluetooth recording (Settings > Bluetooth), as it is now. */
export interface RecordedDevice {
  address: string;
  /** 'public' or 'random', when BlueZ says. */
  addressType: string | null;
  name: string | null;
  /** What the hub already reads it as, if anything. */
  known: DeviceKind | null;
  /** What a RAPT device calls itself (PillG1...), and its firmware, if it says. */
  deviceType: string | null;
  firmware: string | null;
  /** Its latest manufacturer data (hex) by company id ("0x4152"), and service data by UUID. */
  manufacturer: Record<string, string>;
  serviceData: Record<string, string>;
  uuids: string[];
  /** dBm: the latest, and the strongest. */
  rssi: number | null;
  bestRssi: number | null;
  /** Adverts heard (BlueZ passes one on only when its signal strength or data changes). */
  heard: number;
  /** How many times its data changed. */
  changes: number;
  firstAt: number;
  lastAt: number;
  /** Adapters (hci0) and relays ("relay:shed") that heard it. */
  sources: string[];
}

export interface RecordingNote {
  at: number;
  text: string;
}

/** The hub's Bluetooth recording, for adding a device it doesn't know yet. */
export interface BluetoothRecording {
  state: 'idle' | 'recording' | 'stopped';
  startedAt: number | null;
  /** When it stops by itself. */
  endsAt: number | null;
  stoppedAt: number | null;
  /** Why the hub's own Bluetooth isn't in the recording (only relays are), if it isn't. */
  radioError: string | null;
  /** It reached a limit, so some of what was heard isn't in it. */
  full: boolean;
  notes: RecordingNote[];
  /** Strongest signal first (the first 300). */
  devices: RecordedDevice[];
  /** All the devices heard. */
  deviceCount: number;
}

export interface HubSettings {
  /** Shown in the header and the browser tab. */
  name: string;
  /**
   * Default units for browsers that haven't picked their own (and for notifications and screens). `pressure` is
   * missing from what versions from before RAPT Pressure Controllers saved and sent (this hub fills it in: psi).
   */
  units: { gravity: GravityUnit; temperature: TemperatureUnit; pressure?: PressureUnit };
  abvFormula: AbvFormula;
  /** Check GitHub for new releases once a day. */
  updateCheck: boolean;
  /** Listen with the hub's own Bluetooth. Off on a machine without it (in a container, say); relays still work. */
  bluetooth: boolean;
  /** Decimals readings are shown with, in the app, notifications and screen pictures. */
  decimals: Decimals;
}

export const DEFAULT_HUB_SETTINGS: HubSettings = {
  name: 'RaptHooker',
  units: { gravity: 'sg', temperature: 'C', pressure: 'psi' },
  abvFormula: 'standard',
  updateCheck: true,
  bluetooth: true,
  decimals: { ...DEFAULT_DECIMALS },
};

/**
 * The name a new hub starts with, saved when its database is created. DEFAULT_HUB_SETTINGS keeps the old one, so hubs
 * that never saved a name keep sending it in webhooks.
 */
export const NEW_HUB_NAME = 'BrewHooker';

/** The hub's name as it's shown (not as webhooks send it): the old default, RaptHooker, shows as BrewHooker. */
export function shownHubName(name: string): string {
  return name === DEFAULT_HUB_SETTINGS.name ? NEW_HUB_NAME : name;
}

export interface MqttSettings {
  enabled: boolean;
  /** mqtt://host:1883 or mqtts://host:8883 */
  url: string;
  username: string;
  password: string;
  /** Readings go to `<topic>/<pill id>/state`. */
  topic: string;
  /** Announce each pill to Home Assistant. */
  discovery: boolean;
  discoveryPrefix: string;
  retain: boolean;
  skipImplausible: boolean;
}

export const DEFAULT_MQTT_SETTINGS: MqttSettings = {
  enabled: false,
  url: '',
  username: '',
  password: '',
  topic: 'rapthooker',
  discovery: true,
  discoveryPrefix: 'homeassistant',
  retain: true,
  skipImplausible: true,
};

export interface MqttStatus {
  state: 'off' | 'connecting' | 'connected' | 'error';
  error: string | null;
  lastPublishAt: number | null;
}

export interface S3Settings {
  enabled: boolean;
  /** e.g. https://s3.eu-west-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com, http://nas:9000 */
  endpoint: string;
  region: string;
  bucket: string;
  /** Folder in the bucket, e.g. rapthooker/ */
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Address the bucket as endpoint/bucket rather than bucket.endpoint (MinIO and most NAS servers need this). */
  pathStyle: boolean;
}

export interface BackupSettings {
  /** Copy each backup to a USB stick labelled RAPTHOOKER when one is plugged in. */
  usb: boolean;
  s3: S3Settings;
  /** Also save every brew as CSV once a week. */
  weeklyCsv: boolean;
}

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  usb: true,
  s3: {
    enabled: false,
    endpoint: '',
    region: 'us-east-1',
    bucket: '',
    prefix: 'rapthooker/',
    accessKeyId: '',
    secretAccessKey: '',
    pathStyle: true,
  },
  weeklyCsv: true,
};

export type BackupTarget = 'local' | 'usb' | 's3';

export interface BackupTargetStatus {
  target: BackupTarget;
  at: number | null;
  ok: boolean | null;
  error: string | null;
  file: string | null;
  /** A state that isn't an error, e.g. "No USB stick plugged in". */
  note?: string | null;
}

/** A backup file kept on the hub. */
export interface BackupFile {
  name: string;
  bytes: number;
  at: number;
  /**
   * daily: a nightly backup; pre-restore: the data as it was just before a restore; pre-update: as it was just before
   * an update changed how it's stored.
   */
  kind: 'daily' | 'pre-restore' | 'pre-update';
}

/** GET /api/backups */
export interface BackupOverview {
  /** Where the daily backups are kept on the hub. */
  dir: string;
  /** Local time of the daily backup, HH:MM. */
  time: string;
  keep: number;
  files: BackupFile[];
  targets: BackupTargetStatus[];
  /** Whether the RAPTHOOKER USB stick is plugged in (null when USB copies are off). */
  usbPresent: boolean | null;
  /** The last weekly CSV export. */
  csv: { at: number | null; folder: string | null; error: string | null };
  /** The last restore, if the data came from one. */
  lastRestore: { at: number; previous: string } | null;
  /** A backup is running right now. */
  running: boolean;
}

/** POST /api/backups/restore */
export interface RestoreResult {
  /** The hub is restarting to finish the restore (false in development: restart it yourself). */
  restarting: boolean;
  pills: number;
  brews: number;
  readings: number;
}

export interface UpdateInfo {
  current: string;
  latest: string | null;
  available: boolean;
  /** Release notes (markdown). */
  notes: string | null;
  url: string | null;
  checkedAt: number | null;
  error: string | null;
  /** The hub was installed with install.sh, so it can update itself. */
  canSelfUpdate: boolean;
  /** Set when the hub runs a development build (deployed from source, not a release): its version number doesn't say what it runs. */
  devBuild: DevBuild | null;
  /** A development build that can replace itself with the latest release. */
  canSwitchToRelease: boolean;
  state: 'idle' | 'updating' | 'failed';
  /** The version being installed while `state` is 'updating', or the one that didn't install when it's 'failed'. */
  target: string | null;
  /** The hub runs a beta: a release with a pre-release version (0.9.0-beta.1), not a development build. */
  prerelease: boolean;
  /** The owner can install a chosen release from here: one of `betas`, or the latest release (going back from a beta). */
  canInstall: boolean;
  /** Beta versions published on GitHub, newest first, as of `betasCheckedAt`. Ones older than the latest release aren't listed. */
  betas: BetaRelease[];
  betasCheckedAt: number | null;
  betasError: string | null;
  /** On a beta: the newest later beta of the same line (0.9.0-beta.2 for 0.9.0-beta.1), if one is out. */
  newerBeta: string | null;
}

/** A beta version (a GitHub pre-release) that a hub can install from Settings → Updates. */
export interface BetaRelease {
  version: string;
  /** The release's title on GitHub. */
  name: string | null;
  /** Release notes (markdown). */
  notes: string | null;
  url: string;
  publishedAt: number | null;
}

/** Where a development build came from, as far as the build knew. */
export interface DevBuild {
  /** Short git commit it was built from. */
  commit: string | null;
  /** Built with uncommitted changes. */
  changes: boolean;
  builtAt: number | null;
}

export interface HubAddress {
  kind: 'lan' | 'mdns' | 'tailscale';
  url: string;
}

export interface DiskStatus {
  totalBytes: number;
  freeBytes: number;
  /** Everything in the data folder (database, backups, exports). */
  dataBytes: number;
  dbBytes: number;
}

export interface HubWarning {
  id: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  at: number;
  level: LogLevel;
  msg: string;
  /** The part of the hub that logged it (ble, webhooks...). */
  svc: string | null;
  /** Extra fields, as JSON. */
  detail: string | null;
}

export interface HubStatus {
  version: string;
  startedAt: number;
  now: number;
  node: string;
  platform: string;
  hostname: string;
  clockSynced: boolean;
  ble: BleStatus;
  dbSizeBytes: number;
  readings: number;
  lastBackup: { at: number; file: string } | null;
  backupError: string | null;
  backups: BackupTargetStatus[];
  disk: DiskStatus | null;
  warnings: HubWarning[];
  mqtt: MqttStatus;
  update: UpdateInfo;
}

export type LiveMessage =
  | {
      type: 'hello';
      pills: Pill[];
      nearby: NearbyPill[];
      ble: BleStatus;
      clockSynced: boolean;
      hub: HubSettings;
      /** Not sent by hubs from before screens. */
      screens?: ScreenDevice[];
      /** Not sent by hubs from before scales. */
      scales?: ScaleBoard[];
    }
  | { type: 'pill'; pill: Pill }
  | { type: 'pill-removed'; pillId: string }
  | { type: 'reading'; pillId: string; reading: Reading }
  | { type: 'nearby'; nearby: NearbyPill[] }
  | { type: 'ble'; ble: BleStatus; clockSynced: boolean }
  | { type: 'brew'; brew: Brew }
  | { type: 'brew-removed'; brewId: string; pillId: string }
  | { type: 'keg'; keg: Keg }
  | { type: 'keg-removed'; kegId: string; pillId: string }
  | { type: 'webhook'; webhookId: string; status: WebhookStatus }
  | { type: 'alert'; event: AlertEvent }
  /** Alerts that were acknowledged (by someone, or by themselves when their brew ended). */
  | { type: 'alert-acks'; ids: number[]; at: number }
  /** Alerts taken off the charts, or put back. */
  | { type: 'alert-hidden'; ids: number[]; hidden: boolean }
  | { type: 'hub'; hub: HubSettings }
  | { type: 'update'; update: UpdateInfo }
  | { type: 'screen'; screen: ScreenDevice }
  | { type: 'screen-removed'; screenId: string }
  | { type: 'screen-setup'; setup: ScreenSetupProgress }
  | { type: 'screens-found'; found: FoundScreen[] }
  | { type: 'ispindel-hotspots'; hotspots: IspindelHotspot[]; scannedAt: number | null }
  | { type: 'ispindel-setup'; setup: IspindelSetupProgress }
  | { type: 'scale'; scale: ScaleBoard }
  | { type: 'scale-removed'; scaleId: string }
  | { type: 'scale-setup'; setup: ScaleSetupProgress }
  | { type: 'scales-found'; found: FoundScale[]; hotspots: ScaleHotspot[]; scannedAt: number | null }
  | { type: 'scale-event'; event: ScaleEvent }
  /** What was in a device's keg a while ago turned out to be different: its history is worth fetching again. */
  | { type: 'history'; pillId: string }
  | { type: 'ping'; at: number };

/** What kind of machine the hub runs on (Settings → Hardware). New kinds are added, never renamed. */
export type HubPlatform = 'raspberry-pi' | 'linux' | 'docker' | 'windows' | 'macos' | 'esp32';

/** The hub's features that depend on what it runs on, in the order Settings → Hardware lists them. */
export const HARDWARE_FEATURES = [
  'bluetooth',
  'relays',
  'webhooks',
  'mqtt',
  'email',
  'notifications',
  'screens',
  'screenSetup',
  'ispindelSetup',
  'usbBackups',
  's3Backups',
  'selfUpdate',
  'remoteAccess',
  'ownScreen',
] as const;
export type HardwareFeatureId = (typeof HARDWARE_FEATURES)[number];

/**
 * Why a feature isn't available: this hardware can't do it, it hasn't been done for this hardware yet, it's switched
 * off (in the settings or the config file), or it needs something the hub isn't set up with (Tailscale for HTTPS, a
 * Wi-Fi adapter it can use...).
 */
export type HardwareFeatureNote = 'hardware' | 'coming' | 'off' | 'setup';

export interface HardwareFeature {
  id: HardwareFeatureId;
  available: boolean;
  note: HardwareFeatureNote | null;
}

/** Settings → Hardware: what the hub runs on and what it can do there. */
export interface HardwareInfo {
  platform: HubPlatform;
  /** The machine, as it describes itself ("Raspberry Pi 4 Model B Rev 1.4"), when it can say. */
  model: string | null;
  /** Its operating system ("Debian GNU/Linux 12 (bookworm)", "ESP-IDF v5.5.6"), when known. */
  os: string | null;
  cpu: string | null;
  memoryBytes: number | null;
  /** The name it answers to on the network (name.local), when known. */
  networkName: string | null;
  /** The name can be changed in Settings (an ESP32 hub); on a computer it's the computer's own name. */
  networkNameEditable: boolean;
  /** A new name saved that takes effect when the hub next starts. */
  networkNamePending: string | null;
  /** The hub's time zone ("Europe/Berlin"), which daily backups and its clock go by, when it can say. */
  timeZone: string | null;
  /** The time zone can be set in Settings (an ESP32 hub); on a computer it's the computer's own. */
  timeZoneEditable: boolean;
  /** It can be emptied and put back as it came, from Settings (an ESP32 hub). */
  factoryResettable: boolean;
  /**
   * The hub's own Wi-Fi hotspot, whose password is set in Settings (an ESP32 board without a screen: it comes on when the
   * hub is off its network), for the owner; otherwise null. `defaultPassword`: it still has DEFAULT_HOTSPOT_PASSWORD.
   */
  hotspot: { ssid: string; defaultPassword: boolean } | null;
  features: HardwareFeature[];
}

/** An ESP32 board's hotspot password until it's given its own (firmware/hub/main/hotspot.h): in the docs, for anyone. */
export const DEFAULT_HOTSPOT_PASSWORD = 'brewhooker';
