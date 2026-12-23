import { DEFAULT_DECIMALS, type AbvFormula, type Decimals, type GravityUnit, type PressureUnit, type TemperatureUnit } from './types.js';

/** The decimals the app offers for each. Any whole number up to MAX_DECIMALS is understood. */
export const DECIMAL_CHOICES: { readonly [K in keyof Decimals]: readonly number[] } = {
  sg: [3, 4],
  plato: [1, 2],
  temperature: [1, 2],
};

export const MAX_DECIMALS = 6;

/** A number of decimals, or null if it isn't one (a whole number from 0 to MAX_DECIMALS). */
export function decimalsOrNull(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_DECIMALS ? n : null;
}

/** Decimals as saved, with anything missing or not understood at its default. */
export function decimalsFrom(v: unknown): Decimals {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return {
    sg: decimalsOrNull(o.sg) ?? DEFAULT_DECIMALS.sg,
    plato: decimalsOrNull(o.plato) ?? DEFAULT_DECIMALS.plato,
    temperature: decimalsOrNull(o.temperature) ?? DEFAULT_DECIMALS.temperature,
  };
}

/** The decimals for a gravity in `unit`. */
export const gravityDecimals = (d: Decimals, unit: GravityUnit): number => (unit === 'plato' ? d.plato : d.sg);

/** SG decimals past this many are shown dimmed: they're mostly noise. */
export const SG_STEADY_DECIMALS = 3;

/** A number with `decimals` decimals and a "." (for messages), without a "-0" for tiny negative numbers. */
export function fixedText(value: number, decimals: number): string {
  const s = value.toFixed(decimals);
  return Number(s) === 0 ? (0).toFixed(decimals) : s;
}

/** Degrees Plato from specific gravity (the usual cubic fit). */
export function sgToPlato(sg: number): number {
  return -616.868 + 1111.14 * sg - 630.272 * sg ** 2 + 135.997 * sg ** 3;
}

/** Specific gravity from degrees Plato. */
export function platoToSg(plato: number): number {
  return 1 + plato / (258.6 - (plato / 258.2) * 227.1);
}

export const cToF = (c: number): number => (c * 9) / 5 + 32;
export const fToC = (f: number): number => ((f - 32) * 5) / 9;

export function round(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

export function gravityIn(sg: number, unit: GravityUnit): number {
  return unit === 'plato' ? round(sgToPlato(sg), 2) : round(sg, 4);
}

export function gravityFrom(value: number, unit: GravityUnit): number {
  return unit === 'plato' ? platoToSg(value) : value;
}

export function temperatureIn(c: number, unit: TemperatureUnit): number {
  return unit === 'F' ? round(cToF(c), 2) : round(c, 2);
}

export function temperatureFrom(value: number, unit: TemperatureUnit): number {
  return unit === 'F' ? fToC(value) : value;
}

export const PRESSURE_UNITS: readonly PressureUnit[] = ['psi', 'kPa', 'bar'];

/** kPa in one of each. */
const KPA_IN: Record<PressureUnit, number> = { psi: 6.894757293168361, kPa: 1, bar: 100 };

/** Decimals a pressure is shown with in each unit: about the 0.1 psi a RAPT Pressure Controller measures to. */
export const PRESSURE_DECIMALS: Record<PressureUnit, number> = { psi: 1, kPa: 0, bar: 2 };

/** A pressure unit as saved, or psi (a RAPT Pressure Controller's own default) if it isn't one. */
export const pressureUnitFrom = (v: unknown): PressureUnit => (PRESSURE_UNITS.includes(v as PressureUnit) ? (v as PressureUnit) : 'psi');

/** kPa in `unit`, unrounded. */
export const pressureIn = (kPa: number, unit: PressureUnit): number => kPa / KPA_IN[unit];

/** A pressure in `unit` in kPa. */
export const pressureFrom = (value: number, unit: PressureUnit): number => value * KPA_IN[unit];

/** A temperature difference (offsets, hysteresis) converted between units. */
export function temperatureDeltaIn(deltaC: number, unit: TemperatureUnit): number {
  return unit === 'F' ? (deltaC * 9) / 5 : deltaC;
}

/**
 * ABV from original and current gravity.
 * 'standard': the common homebrew formula, (OG − FG) × 131.25.
 * 'alternative': stays accurate for strong beers (Daniels/Hall: 76.08 × (OG − FG) / (1.775 − OG) × FG / 0.794).
 */
export function abv(og: number, fg: number, formula: AbvFormula = 'standard'): number {
  if (!(og > 1) || !(fg > 0)) return 0;
  if (formula === 'standard') return Math.max(0, (og - fg) * 131.25);
  return Math.max(0, ((76.08 * (og - fg)) / (1.775 - og)) * (fg / 0.794));
}

export const ABV_FORMULAS: { id: AbvFormula; label: string; formula: string }[] = [
  { id: 'standard', label: 'Standard', formula: '(OG − FG) × 131.25' },
  { id: 'alternative', label: 'Alternative (better for strong beers)', formula: '76.08 × (OG − FG) / (1.775 − OG) × FG / 0.794' },
];

/** Apparent attenuation, %. */
export function attenuation(og: number, fg: number): number {
  if (!(og > 1)) return 0;
  return ((og - fg) / (og - 1)) * 100;
}

/** Gravity points: 1.050 → 50. */
export const points = (sg: number): number => (sg - 1) * 1000;
