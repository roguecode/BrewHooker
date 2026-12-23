import { z } from 'zod';
import { vesselSchema } from './devices.js';
import { platformValues, type ScalePlatform } from './scales.js';

/**
 * Kegs and CO2 cylinders put on a device that measures how much is left in them (a scale's platform, or a Laser Level
 * for a keg), and the types of keg and cylinder people have.
 */

/** What can be put on a scale and followed until it's empty: a keg of beer, or a CO2 cylinder. */
export type KegKind = 'keg' | 'co2';

export const KEG_KINDS: readonly KegKind[] = ['keg', 'co2'];

/** The keg (or cylinder) something was in on a scale: what its readings are worked out with. */
export interface KegContainer {
  kind: KegKind;
  /** The type of keg it is ("KegLand 19 L"), or '' if nobody said. */
  name: string;
  /** Empty, g. */
  emptyG: number;
  /** What it holds when full, g (0: not known). */
  capacityG: number;
  /** Of the beer, g per ml. */
  density: number;
}

/** A type of keg or cylinder: how much it holds and what it weighs empty. */
export interface KegType {
  id: string;
  kind: KegKind;
  name: string;
  /** A keg: litres when full. Null for a cylinder. */
  capacityL: number | null;
  /** A cylinder: g of CO2 when full. Null for a keg. */
  capacityG: number | null;
  /** Empty, g; null when it isn't known (a cylinder has its own stamped on it). */
  emptyG: number | null;
  /** Comes with BrewHooker: it can't be changed, and its weight is approximate. */
  builtIn: boolean;
}

const GALLON = 3.785411784;
const POUND = 453.59237;
const keg = (id: string, name: string, capacityL: number, emptyG: number | null): KegType => ({
  id,
  kind: 'keg',
  name,
  capacityL: Math.round(capacityL * 10) / 10,
  capacityG: null,
  emptyG,
  builtIn: true,
});
const cylinder = (id: string, name: string, capacityG: number): KegType => ({
  id,
  kind: 'co2',
  name,
  capacityL: null,
  capacityG: Math.round(capacityG),
  emptyG: null,
  builtIn: true,
});

/**
 * Common kegs and cylinders, the same ones as a RogueBrew Scale has. An empty weight is only given where someone
 * publishes one, and rounded to 100 g, as they vary with the maker, the lid and the posts. Never change an id: the scale
 * knows them by it.
 */
export const KEG_TYPES: readonly KegType[] = [
  // bahnik.cz's KegLand 19 L ball lock keg: 4.76 kg, and 4.827 kg packed.
  keg('kegland-19', 'KegLand 19 L', 19, 4800),
  // Shops list anything from 3.5 to 4.3 kg.
  keg('kegland-9-5', 'KegLand 9.5 L', 9.5, null),
  // The maker's table (brewmasterwholesale.com, shop.gsdraft.com): 5.0, 6.75 and 9.5 lb.
  keg('torpedo-1-5gal', 'Torpedo 1.5 gal', 1.5 * GALLON, 2300),
  keg('torpedo-2-5gal', 'Torpedo 2.5 gal', 2.5 * GALLON, 3100),
  keg('torpedo-5gal', 'Torpedo 5 gal', 5 * GALLON, 4300),
  // Listed at anything from 5.6 to 7.5 kg.
  keg('us-sixth', 'US 1/6 barrel', 5.16 * GALLON, null),
  // wholesalebeerparts.com's keg weights: 30 and 27 lb.
  keg('us-half', 'US 1/2 barrel', 15.5 * GALLON, 13_600),
  keg('euro-50', '50 L Euro', 50, 12_200),
  cylinder('co2-2', 'CO2 2 kg', 2000),
  cylinder('co2-2-6', 'CO2 2.6 kg', 2600),
  cylinder('co2-6', 'CO2 6 kg', 6000),
  cylinder('co2-6-35', 'CO2 6.35 kg', 6350),
  cylinder('co2-5lb', 'CO2 5 lb', 5 * POUND),
  cylinder('co2-10lb', 'CO2 10 lb', 10 * POUND),
  cylinder('co2-20lb', 'CO2 20 lb', 20 * POUND),
];

/** What a type of keg holds in g, with beer of this density in it. Null when it isn't known. */
export const typeCapacityG = (type: Pick<KegType, 'capacityL' | 'capacityG'>, density: number): number | null =>
  type.capacityL !== null ? Math.round(type.capacityL * density * 1000) : type.capacityG;

/** A platform's settings as the keg (or cylinder) on it, or null if it's set up for something else. */
export const containerOn = (
  p: Pick<ScalePlatform, 'container' | 'emptyG' | 'capacityG' | 'density'> | undefined,
  name = '',
): KegContainer | null =>
  p && p.container !== 'other' ? { kind: p.container, name, emptyG: p.emptyG, capacityG: p.capacityG, density: p.density } : null;

/** A keg's settings the way a platform has them, to work out what's in it (platformValues). */
export const asPlatform = (c: KegContainer): Pick<ScalePlatform, 'container' | 'emptyG' | 'capacityG' | 'density'> => ({
  container: c.kind,
  emptyG: c.emptyG,
  capacityG: c.capacityG,
  density: c.density,
});

/** Why what's on the scale can't be this keg: nothing's there, it's lighter than when empty, or it's over-full. */
export type KegProblem = 'nothing' | 'light' | 'over';

/** Less than this on a platform (g) is nothing. */
export const NOTHING_G = 300;
/** An empty keg can weigh this much less (g) than its type does. */
const LIGHT_G = 100;
/** Fuller than this (%) isn't a full keg. */
const OVER_PCT = 110;

/** What a weight on the scale (g) would mean with this keg or cylinder on it, before it's kegged up. */
export function weighKeg(
  grossG: number,
  c: Omit<KegContainer, 'name'>,
): { contents: number; fill: number | null; volume: number | null; problem: KegProblem | null } {
  const v = platformValues(grossG, { container: c.kind, emptyG: c.emptyG, capacityG: c.capacityG, density: c.density })!;
  const problem = grossG < NOTHING_G ? 'nothing' : v.contents < -LIGHT_G ? 'light' : v.fill !== null && v.fill > OVER_PCT ? 'over' : null;
  return { ...v, problem };
}

export const kegKindSchema = z.enum(['keg', 'co2']);

/** The keg or cylinder being put on a scale (its density stays the platform's unless it's given). */
export const kegContainerSchema = z.object({
  kind: kegKindSchema.default('keg'),
  name: z.string().trim().max(40).default(''),
  emptyG: z.number().min(0).max(500_000),
  capacityG: z.number().min(0).max(500_000),
  density: z.number().min(0.5).max(2).optional(),
});
export type KegContainerInput = z.input<typeof kegContainerSchema>;

/** Kegging a beer up on a Laser Level or a scale (or putting a cylinder on), or changing one: everything is optional. */
export const kegInputSchema = z.object({
  name: z.string().trim().max(60).optional(),
  style: z.string().trim().max(60).optional(),
  abv: z.number().min(0).max(30).nullable().optional(),
  brewId: z.string().min(1).max(64).nullable().optional(),
  keggedAt: z.number().int().positive().optional(),
  /** On a scale: the keg it's in. The platform is set up for it. */
  container: kegContainerSchema.optional(),
});

export const kegStartSchema = kegInputSchema.extend({ pillId: z.string().min(1).max(64) });

export const kegPatchSchema = kegInputSchema.extend({
  endedAt: z.number().int().positive().nullable().optional(),
  /** An earlier keg under a Laser Level: the keg it was in. */
  vessel: vesselSchema.optional(),
});

export const kegEndSchema = z.object({ at: z.number().int().positive().optional() });

export type KegInputBody = z.input<typeof kegInputSchema>;
export type KegPatchBody = z.input<typeof kegPatchSchema>;

/** A type of keg or cylinder of one's own. */
export const kegTypeInputSchema = z.object({
  kind: kegKindSchema.default('keg'),
  name: z.string().trim().min(1).max(40),
  capacityL: z.number().min(0.1).max(1000).nullable().default(null),
  capacityG: z.number().min(1).max(500_000).nullable().default(null),
  emptyG: z.number().min(0).max(500_000).nullable().default(null),
});
export type KegTypeInput = z.input<typeof kegTypeInputSchema>;

export const kegTypePatchSchema = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  capacityL: z.number().min(0.1).max(1000).nullable().optional(),
  capacityG: z.number().min(1).max(500_000).nullable().optional(),
  emptyG: z.number().min(0).max(500_000).nullable().optional(),
});
export type KegTypePatch = z.input<typeof kegTypePatchSchema>;
