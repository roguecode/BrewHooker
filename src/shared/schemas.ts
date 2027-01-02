import { z } from 'zod';
import { servingUnitSchema, vesselSchema } from './devices.js';
import { MAX_DECIMALS } from './units.js';

/** Request bodies and queries the API accepts. The web app checks its forms against the same schemas before sending. */

export const SG_LIMITS = { min: 0.95, max: 1.2 } as const;

export const sgSchema = z.number().min(SG_LIMITS.min).max(SG_LIMITS.max);
/** A number of decimals to show. */
export const decimalsSchema = z.number().int().min(0).max(MAX_DECIMALS);
export const pillColorSchema = z.string().regex(/^#[0-9a-f]{6}$/i, 'A colour like #a78bfa');
export const pillIdsSchema = z.union([z.literal('all'), z.array(z.string().min(1).max(64)).max(200)]);

// Session

export const loginSchema = z.object({ pin: z.string().max(64) });

export const ownerPinSchema = z.object({ pin: z.string().max(64), currentPin: z.string().max(64).optional() });

// Pills

export const raptThingNameSchema = z
  .string()
  .trim()
  .min(4)
  .max(127)
  .refine((s) => !s.includes('\0'), 'Invalid thingName');

export const adoptPillSchema = z.object({
  address: z.string().min(11).max(17),
  name: z.string().trim().max(60).optional(),
  color: pillColorSchema.optional(),
  kind: z.enum(['temp-controller', 'ferm-chamber', 'pressure-controller']).optional(),
  thingName: raptThingNameSchema.optional(),
  probeOnly: z.boolean().optional(),
  linkedPillId: z.string().min(1).max(64).nullable().optional(),
  chamberPillIds: z.array(z.string().min(1).max(64)).max(20).optional(),
});

export const tiltPointSchema = z.object({
  tilt: z.number().min(0).max(90),
  sg: sgSchema,
  at: z.number().int().nonnegative(),
});

export const pillModelSchema = z.object({
  gravitySource: z.enum(['pill', 'tilt']),
  tiltPoints: z.array(tiltPointSchema).max(20),
  velocitySource: z.enum(['pill', 'computed']),
  velocityHours: z.number().int().min(6).max(72),
  smoothing: z.enum(['off', 'light', 'strong']),
});

export const pillPatchSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  color: pillColorSchema.optional(),
  offsets: z.object({ gravity: z.number().min(-0.05).max(0.05), temperature: z.number().min(-10).max(10) }).optional(),
  archived: z.boolean().optional(),
  model: pillModelSchema.partial().optional(),
  order: z.number().int().min(0).max(10_000).optional(),
  /** The keg under a RAPT Laser Level. */
  vessel: vesselSchema.optional(),
  /** A Laser Level's own unit for how much is left (null: none). */
  servingUnit: servingUnitSchema.nullable().optional(),
  /** Key for decrypting a RAPT Temperature Controller, Fermentation Chamber or Pressure Controller's adverts. */
  thingName: raptThingNameSchema.optional(),
  /** Record only the controller's built-in probe readings heard during its paired Pill's transmissions. */
  probeOnly: z.boolean().optional(),
  /** The Pill on this hub paired as the controller's sensor. */
  linkedPillId: z.string().min(1).max(64).nullable().optional(),
  /** Hydrometers sitting inside this RAPT controller/chamber, shown on its page and combined chart. */
  chamberPillIds: z.array(z.string().min(1).max(64)).max(20).optional(),
});

/** Kegging a beer up under a Laser Level, or changing one: everything is optional. */
export const kegInputSchema = z.object({
  name: z.string().trim().max(60).optional(),
  style: z.string().trim().max(60).optional(),
  abv: z.number().min(0).max(30).nullable().optional(),
  brewId: z.string().min(1).max(64).nullable().optional(),
  keggedAt: z.number().int().positive().optional(),
});

export const kegStartSchema = kegInputSchema.extend({ pillId: z.string().min(1).max(64) });

export const kegPatchSchema = kegInputSchema.extend({ endedAt: z.number().int().positive().nullable().optional() });

export const kegEndSchema = z.object({ at: z.number().int().positive().optional() });

export const pillOrderSchema = z.object({ ids: z.array(z.string().min(1).max(64)).max(200) });

/** A range of a device's history to leave out of its charts. */
export const chartExclusionSchema = z
  .object({ from: z.number().int().positive(), to: z.number().int().positive() })
  .refine((e) => e.to > e.from, { message: '"to" must be after "from"', path: ['to'] });

/** An advert heard by a Bluetooth relay (e.g. an ESP32 running ESPHome). */
const advertData = z
  .string()
  .regex(/^([0-9A-Fa-f]{2})*$/)
  .max(64);
/** A 16-, 32- or 128-bit Bluetooth UUID. */
const bluetoothUuid = z.string().regex(/^([0-9A-Fa-f]{4}|[0-9A-Fa-f]{8}|[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})$/);

export const relayAdvertSchema = z.object({
  address: z.string().regex(/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/, 'A Bluetooth address like AA:BB:CC:DD:EE:FF'),
  rssi: z.number().int().min(-127).max(20).nullable().default(null),
  /** Company id → manufacturer data (hex, without the company id). */
  manufacturerData: z.record(z.string().regex(/^\d+$/), advertData),
  /** How long ago the relay heard it, in ms, when it sends adverts in batches. */
  ageMs: z.number().int().min(0).max(300_000).optional(),
  /** Service UUID → service data (hex). Only kept by a Bluetooth recording, like the next two. */
  serviceData: z.record(bluetoothUuid, advertData).optional(),
  serviceUuids: z.array(bluetoothUuid).max(32).optional(),
  name: z.string().max(248).nullable().optional(),
});

export const relayBodySchema = z.object({
  relay: z.string().trim().min(1).max(60).default('relay'),
  adverts: z.array(relayAdvertSchema).min(1).max(50),
});

export const nearbyIgnoreSchema = z.object({ address: z.string().min(11).max(17), ignored: z.boolean().default(true) });

export const historyQuerySchema = z.object({
  from: z.coerce.number().int(),
  to: z.coerce.number().int(),
  points: z.coerce.number().int().min(10).max(4000).default(800),
  /** "1": leave out the pill's excluded ranges (as its charts do). */
  exclude: z.enum(['0', '1']).default('0'),
});

export const csvExportQuerySchema = z.object({ from: z.coerce.number().int().default(0), to: z.coerce.number().int().optional() });

// Brews

export const brewFields = {
  name: z.string().trim().min(1).max(100),
  style: z.string().trim().max(100),
  notes: z.string().max(5000),
  og: sgSchema.nullable(),
  targetFg: sgSchema.nullable(),
};

const abvFormulaSchema = z.enum(['standard', 'alternative']);

export const brewListQuerySchema = z.object({ pill: z.string().optional() });

export const startBrewSchema = z.object({
  pillId: z.string().min(1),
  name: brewFields.name,
  style: brewFields.style.default(''),
  notes: brewFields.notes.default(''),
  og: brewFields.og.default(null),
  targetFg: brewFields.targetFg.default(null),
  /** The ABV formula for this brew, or null for the hub's. */
  abvFormula: abvFormulaSchema.nullable().default(null),
  startedAt: z.number().int().positive().optional(),
  /** A brew profile whose alerts and planned events the brew starts with. */
  profileId: z.string().min(1).max(64).optional(),
});

export const brewPatchSchema = z.object({
  name: brewFields.name.optional(),
  style: brewFields.style.optional(),
  notes: brewFields.notes.optional(),
  og: brewFields.og.optional(),
  targetFg: brewFields.targetFg.optional(),
  /** Final gravity typed in, or null to take it from the readings. */
  fg: sgSchema.nullable().optional(),
  /** The ABV formula for this brew, or null for the hub's. */
  abvFormula: abvFormulaSchema.nullable().optional(),
  startedAt: z.number().int().positive().optional(),
  endedAt: z.number().int().positive().nullable().optional(),
});

export const endBrewSchema = z.object({ endedAt: z.number().int().positive().optional() });

export const brewEventKindSchema = z.enum(['dry_hop', 'temp_change', 'cold_crash', 'addition', 'note']);

export const brewEventInputSchema = z.object({
  at: z.number().int().positive(),
  endAt: z.number().int().positive().nullable().optional(),
  kind: brewEventKindSchema,
  text: z.string().trim().max(500).default(''),
  hidden: z.boolean().optional(),
  remind: z.boolean().optional(),
  color: pillColorSchema.nullable().optional(),
});

export const brewCompareQuerySchema = z.object({
  ids: z
    .string()
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(z.string().min(1).max(64)).min(1).max(8)),
});

// Webhooks

export const webhookInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  preset: z.string().max(40).default('custom'),
  url: z.string().trim().min(1).max(2000),
  method: z.enum(['POST', 'PUT', 'PATCH', 'GET']).default('POST'),
  headers: z
    .array(
      z.object({
        name: z
          .string()
          .trim()
          .max(200)
          .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]*$/, 'Header names can only use letters, digits and -'),
        value: z.string().max(4000),
      }),
    )
    .max(30)
    .default([]),
  bodyFormat: z.enum(['json', 'form', 'text', 'none']).default('json'),
  body: z.string().max(20_000).default(''),
  intervalMin: z.number().min(1).max(10_080).default(15),
  pillIds: pillIdsSchema.default('all'),
  onlyDuringBrew: z.boolean().default(false),
  onlyNewReadings: z.boolean().default(true),
  gravityUnit: z.enum(['sg', 'plato']).default('sg'),
  temperatureUnit: z.enum(['C', 'F']).default('C'),
  timeoutSec: z.number().int().min(1).max(60).default(15),
  skipImplausible: z.boolean().default(true),
  batch: z.boolean().default(false),
  batchBody: z.string().max(20_000).default(''),
  minChangeGravity: z.number().min(0).max(100).nullable().default(null),
  minChangeTemp: z.number().min(0).max(50).nullable().default(null),
  maxSilenceMin: z.number().min(1).max(10_080).nullable().default(null),
  pausedUntil: z.number().int().positive().nullable().default(null),
  catchUp: z.boolean().default(false),
});

export const webhookImportSchema = z.object({
  app: z.literal('rapthooker'),
  kind: z.literal('webhooks'),
  version: z.literal(1),
  webhooks: z.array(webhookInputSchema).max(500),
});

export const webhookPauseSchema = z.object({ until: z.number().int().positive().nullable() });

export const webhookEnabledSchema = z.object({ enabled: z.boolean() });

export const deliveriesQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

export const webhookTestSchema = z.object({
  webhook: webhookInputSchema,
  webhookId: z.string().nullable().default(null),
  pillId: z.string().nullable().default(null),
});

// Alerts

const ALERT_KIND_VALUES = [
  'temp_above',
  'temp_below',
  'gravity_below',
  'gravity_stable',
  'velocity_slow',
  'velocity_fast',
  'fermentation_started',
  'attenuation_reached',
  'brew_day',
  'battery_below',
  'offline',
] as const;

/** What a rule and a brew's own alert have in common. */
const alertFields = {
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  kind: z.enum(ALERT_KIND_VALUES),
  threshold: z.number().finite(),
  hours: z
    .number()
    .min(1)
    .max(24 * 14)
    .default(48),
  cooldownMin: z.number().int().min(0).max(10_080).default(60),
  channelIds: z.union([z.literal('all'), z.array(z.string().min(1).max(64)).max(50)]).default('all'),
  message: z.string().trim().max(200).default(''),
  addToTimeline: z.boolean().default(false),
};

/** Thresholds that only make sense one way round, by kind. */
function checkThreshold(r: { kind: (typeof ALERT_KIND_VALUES)[number]; threshold: number }, ctx: z.RefinementCtx): void {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', path: ['threshold'], message });
  // The velocity is negative while fermenting, but these count the points it drops: 12 for a velocity of −12.
  if ((r.kind === 'velocity_slow' || r.kind === 'velocity_fast') && !(r.threshold > 0))
    issue('More than 0: the points it drops a day (12 for a velocity of −12)');
  if (r.kind === 'fermentation_started' && !(r.threshold > 0 && r.threshold <= 200)) issue('More than 0: the points it has dropped');
  if (r.kind === 'attenuation_reached' && !(r.threshold > 0 && r.threshold <= 100)) issue('A percentage from 1 to 100');
  if (r.kind === 'brew_day' && !(r.threshold > 0 && r.threshold <= 365)) issue('More than 0 days, and up to 365');
}

export const alertInputSchema = z
  .object({ ...alertFields, pillIds: pillIdsSchema.default('all'), onlyDuringBrew: z.boolean().default(false) })
  .superRefine(checkThreshold);

/** An alert for one brew: the brew says which pill, and while it runs. */
export const brewAlertInputSchema = z.object(alertFields).superRefine(checkThreshold);

export const alertEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  /** Only one pill's. */
  pillId: z.string().min(1).max(64).optional(),
  /** 1: only alerts that went off and wait to be acknowledged. */
  unacked: z
    .enum(['0', '1', 'true', 'false'])
    .optional()
    .transform((v) => v === '1' || v === 'true'),
});

/** Acknowledging alerts that went off: these, or all of them. */
export const alertAckSchema = z.object({
  ids: z.union([z.literal('all'), z.array(z.number().int().positive()).min(1).max(500)]),
});

export const alertEventChangeSchema = z.object({ hidden: z.boolean() });

// Brew profiles

const DAY_MS = 86_400_000;

export const profileEventSchema = z
  .object({
    offset: z
      .number()
      .int()
      .min(0)
      .max(365 * DAY_MS),
    endOffset: z
      .number()
      .int()
      .min(0)
      .max(365 * DAY_MS)
      .nullable()
      .default(null),
    kind: brewEventKindSchema,
    text: z.string().trim().max(500).default(''),
    remind: z.boolean().default(true),
  })
  .refine((e) => e.endOffset === null || e.endOffset > e.offset, { path: ['endOffset'], message: 'An event has to end after it starts' })
  .refine((e) => e.kind !== 'note' || e.text !== '', { path: ['text'], message: 'Write something for the note' });

export const brewProfileInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  notes: z.string().max(2000).default(''),
  alerts: z.array(brewAlertInputSchema).max(50).default([]),
  events: z.array(profileEventSchema).max(100).default([]),
});

export const applyProfileSchema = z.object({ profileId: z.string().min(1).max(64) });

// Notification channels

export const channelInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(['ntfy', 'pushover', 'telegram', 'discord', 'email']),
  enabled: z.boolean().default(true),
  config: z.record(z.string().max(64), z.string().max(2000)).default({}),
});

// API tokens

export const tokenInputSchema = z.object({ name: z.string().trim().min(1).max(60), scope: z.enum(['read', 'relay']) });

// Push notifications

export const pushUnsubscribeSchema = z.object({ endpoint: z.string().url() });

// Settings

/** Default units. `pressure` is optional, so a client from before it existed keeps what's saved. */
const unitsSchema = z.object({
  temperature: z.enum(['C', 'F']),
  gravity: z.enum(['sg', 'plato']),
  pressure: z.enum(['psi', 'kPa', 'bar']).optional(),
});

export const settingsBodySchema = z.object({ units: unitsSchema });

export const hubSettingsSchema = z.object({
  name: z.string().trim().min(1).max(40),
  units: unitsSchema,
  abvFormula: abvFormulaSchema,
  updateCheck: z.boolean(),
  /** Optional, so a client from before it existed keeps what's saved rather than switching Bluetooth back on. */
  bluetooth: z.boolean().optional(),
  /** Optional, so a client from before it existed keeps what's saved. */
  decimals: z.object({ sg: decimalsSchema, plato: decimalsSchema, temperature: decimalsSchema }).optional(),
});

export const mqttSettingsSchema = z.object({
  enabled: z.boolean(),
  url: z
    .string()
    .trim()
    .max(500)
    .regex(/^$|^(mqtts?|wss?):\/\/\S+$/, 'A broker address like mqtt://homeassistant.local:1883'),
  username: z.string().max(200),
  password: z.string().max(500),
  topic: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^#+\s]+$/, 'No spaces, # or +'),
  discovery: z.boolean(),
  discoveryPrefix: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^#+\s]+$/, 'No spaces, # or +'),
  retain: z.boolean(),
  skipImplausible: z.boolean(),
});

export const backupSettingsSchema = z.object({
  usb: z.boolean(),
  s3: z.object({
    enabled: z.boolean(),
    endpoint: z
      .string()
      .trim()
      .max(500)
      .regex(/^$|^https?:\/\/\S+$/, 'A URL like https://s3.eu-west-1.amazonaws.com'),
    region: z.string().trim().max(60),
    bucket: z.string().trim().max(100),
    prefix: z.string().trim().max(200),
    accessKeyId: z.string().trim().max(200),
    secretAccessKey: z.string().max(500),
    pathStyle: z.boolean(),
  }),
  weeklyCsv: z.boolean(),
});

export type AdoptPillBody = z.input<typeof adoptPillSchema>;
export type PillPatchBody = z.input<typeof pillPatchSchema>;
export type HistoryQuery = z.output<typeof historyQuerySchema>;
export type StartBrewBody = z.input<typeof startBrewSchema>;
export type BrewPatchBody = z.input<typeof brewPatchSchema>;
export type KegInputBody = z.input<typeof kegInputSchema>;
export type SettingsBody = z.input<typeof settingsBodySchema>;

// Checking forms

/** First problem for each field, keyed by its path ("name", "headers.0.value"). Empty when the input is fine. */
export type FieldErrors = Partial<Record<string, string>>;

/** Plainer wording for the web forms. Messages set on a schema win, and the API keeps zod's own wording. */
export const formErrorMap: z.core.$ZodErrorMap = (iss) => {
  switch (iss.code) {
    case 'invalid_type':
      if (iss.input === undefined || iss.input === null) return 'Required';
      if (iss.expected === 'int') return 'Use a whole number';
      return iss.expected === 'number' ? 'Enter a number' : undefined;
    case 'too_small': {
      const min = Number(iss.minimum);
      if (iss.origin === 'string') return min <= 1 ? 'Required' : `Use at least ${min} characters`;
      if (iss.origin === 'number' || iss.origin === 'int')
        return iss.inclusive === false ? `Must be more than ${min}` : `Must be at least ${min}`;
      return undefined;
    }
    case 'too_big': {
      const max = Number(iss.maximum);
      if (iss.origin === 'string') return `Use at most ${max} characters`;
      if (iss.origin === 'number' || iss.origin === 'int')
        return iss.inclusive === false ? `Must be less than ${max}` : `Must be at most ${max}`;
      if (iss.origin === 'array') return `No more than ${max}`;
      return undefined;
    }
    case 'invalid_value':
      return 'Pick one of the options';
    case 'invalid_format':
      return iss.format === 'url' ? 'Enter a full URL' : undefined;
    default:
      return undefined;
  }
};

/** Turns a zod problem into a message (or undefined for zod's own). */
export type FormErrorMap = z.core.$ZodErrorMap;

/** Checks a payload the way the API will, with `formErrorMap` wording (or another map's, e.g. translated). */
export function checkInput(schema: z.ZodType, value: unknown, errorMap: FormErrorMap = formErrorMap): FieldErrors {
  const result = schema.safeParse(value, { error: errorMap });
  if (result.success) return {};
  const errors: FieldErrors = {};
  for (const issue of result.error.issues) errors[issue.path.join('.')] ??= issue.message;
  return errors;
}
