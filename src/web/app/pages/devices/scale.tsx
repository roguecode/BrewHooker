import { DEFAULT_PLATFORM, platformValues, type ContainerKind, type History, type Pill, type ScalePlatform } from '@rapthooker/shared';
import { fixed } from '../../format';
import { t, tk } from '../../i18n';
import type { useUnits } from '../../units';

type Units = ReturnType<typeof useUnits>;

/** Marked with tk: show them with t(). */
export const CONTAINER_LABELS: Record<ContainerKind, string> = {
  co2: tk('CO2 cylinder'),
  keg: tk('Keg'),
  other: tk('Something else'),
};

/** What's on a scale's platform, as the hub has it (the defaults until the scale has said). */
export const platformOf = (pill: Pick<Pill, 'scale'>): ScalePlatform => pill.scale ?? { ...DEFAULT_PLATFORM, board: '', index: 0 };

/** A keg on a scale holds this many litres when full (null for anything else, or with no size set). */
export const capacityLitres = (p: Pick<ScalePlatform, 'container' | 'capacityG' | 'density'>): number | null =>
  p.container === 'keg' && p.capacityG > 0 && p.density > 0 ? p.capacityG / p.density / 1000 : null;

/** What's in the container at each point of a scale's history: g (or litres for a keg, with `volume`). */
export function scaleSeries(h: History, p: ScalePlatform, volume: boolean): (number | null)[] {
  const weights = h.weight ?? h.ts.map(() => null);
  return weights.map((w) => {
    const v = platformValues(w, p);
    return v === null ? null : volume ? v.volume : v.contents;
  });
}

/** A weight in grams, in the unit in use, split for a big figure. */
export const weightParts = (u: Units, g: number | null | undefined): { value: string; unit: string } => ({
  value: g === null || g === undefined || !Number.isFinite(g) ? '–' : fixed(u.weightValue(g), 2),
  unit: u.weightLabel,
});

/** A rate of loss in g an hour, in a unit that suits it (oz an hour with pounds). */
export function rateText(u: Units, gph: number | null | undefined): string {
  if (gph === null || gph === undefined || !Number.isFinite(gph)) return '–';
  return u.weight === 'lb' ? t('{n} oz/h', { n: fixed(gph / 28.349523125, 1) }) : t('{n} g/h', { n: fixed(gph, 0) });
}

export interface ScaleFlag {
  tone: 'danger' | 'warning';
  label: string;
  title?: string;
}

/** What needs saying about a scale's platform now, most important first. */
export function scaleFlags(pill: Pick<Pill, 'scale' | 'scaleLive'>): ScaleFlag[] {
  const out: ScaleFlag[] = [];
  const live = pill.scaleLive;
  if (pill.scale && !pill.scale.calibrated) {
    out.push({ tone: 'warning', label: t('Not calibrated'), title: t('Calibrate it on its page, with something of a known weight.') });
  }
  if (!live) return out;
  if (live.fault)
    out.push({
      tone: 'danger',
      label: t('Load cell fault'),
      title: t("The scale isn't getting readings from this platform's load cells. Check its wiring."),
    });
  if (live.removed) out.push({ tone: 'warning', label: t('Lifted off'), title: t('There’s less on the platform than when it’s empty.') });
  if (live.leak) out.push({ tone: 'danger', label: t('Leaking?'), title: t('It’s getting lighter steadily, with nothing being poured.') });
  if (live.empty) out.push({ tone: 'danger', label: t('Empty') });
  else if (live.low) out.push({ tone: 'warning', label: t('Running low') });
  return out;
}

/** A number for an input box: no grouping, so it reads back as it is. */
export const plain = (v: number, decimals: number): string => String(Number(v.toFixed(decimals)));

/** A number typed into a box: a decimal point or comma, spaces and grouping ignored; NaN for none at all. */
export function typedNumber(s: string): number {
  let v = s.replace(/[\s\u00a0\u202f']/g, '');
  if (!v) return NaN;
  const point = v.lastIndexOf('.');
  const comma = v.lastIndexOf(',');
  // Both: the last is the decimal separator, the other groups thousands.
  if (point >= 0 && comma >= 0) v = point > comma ? v.replace(/,/g, '') : v.replace(/\./g, '').replace(',', '.');
  else v = v.replace(',', '.');
  return v.trim() === '' ? NaN : Number(v);
}
