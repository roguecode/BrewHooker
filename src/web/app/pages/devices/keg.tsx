import type { CSSProperties } from 'react';
import { DEFAULT_VESSEL, type History, type Keg, type KegKind, type Pill, type Vessel } from '@rapthooker/shared';
import { useUnits } from '../../units';
import { fixed } from '../../format';
import { t } from '../../i18n';

/** The keg under a RAPT Laser Level. */
export const vesselOf = (pill: Pick<Pill, 'vessel'>): Vessel => pill.vessel ?? DEFAULT_VESSEL;

/** Whether it's a keg of beer or a CO2 cylinder. */
export const kegKind = (keg: Pick<Keg, 'container'>): KegKind => keg.container?.kind ?? 'keg';

/** A kegged-up beer's name (or a cylinder's); it's optional. */
export const kegName = (keg: Pick<Keg, 'name' | 'container'>): string =>
  keg.name || (kegKind(keg) === 'co2' ? keg.container?.name || t('CO2 cylinder') : t('Unnamed beer'));

/** How much of a kegged-up beer is left and has been poured, in litres (null until there are readings). */
export function kegLevels(keg: Keg, left: number | null | undefined): { left: number | null; poured: number | null; pct: number | null } {
  const now = left ?? null;
  const start = keg.startVolume;
  if (now === null || start === null) return { left: now, poured: null, pct: null };
  return { left: now, poured: Math.max(0, start - now), pct: start > 0 ? Math.max(0, Math.min(100, (now / start) * 100)) : null };
}

/** Litres in the keg at each point of a Laser Level's (or a scale's) history: the hub goes by the keg it was then. */
export const volumeSeries = (h: History): (number | null)[] => h.volume ?? h.ts.map(() => null);

/** Below this the bar shows the keg is nearly empty. */
export const LOW_FILL = 15;

/** How full the keg (or a scale's container) is, as a bar. */
export function KegBar({
  fill,
  color,
  low = LOW_FILL,
  label,
}: {
  fill: number | null | undefined;
  color: string;
  low?: number;
  label?: string;
}) {
  const pct = fill === null || fill === undefined ? 0 : Math.max(0, Math.min(100, fill));
  return (
    <div
      className={`keg-bar${fill != null && fill < low ? ' low' : ''}`}
      style={{ '--pill': color } as CSSProperties}
      role="meter"
      aria-label={label ?? t('How full the keg is')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={fill == null ? undefined : Math.round(pct)}
    >
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

/** The beer kegged up under a Laser Level, on its card: like a brew's progress, but how much is left. */
export function KegStrip({ keg, pill }: { keg: Keg; pill: Pill }) {
  const u = useUnits();
  const own = pill.servingUnit;
  const { left, poured, pct } = kegLevels(keg, pill.live.latest?.volume);
  return (
    <div className="ferment keg-strip">
      <div className="ferment-top">
        <span className="name">
          <span aria-hidden="true">🍺 </span>
          {kegName(keg)}
          {keg.style && <span className="muted"> · {keg.style}</span>}
        </span>
        {keg.abv !== null && <span className="num">{t('{abv}% ABV', { abv: fixed(keg.abv, 1) })}</span>}
      </div>
      <div
        className="bar"
        role="meter"
        aria-label={t('How much of the beer is left')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct === null ? undefined : Math.round(pct)}
      >
        <i style={{ width: `${pct ?? 0}%` }} />
      </div>
      <div className="ferment-scale">
        <span>{t('Kegged {amount}', { amount: u.volumeText(keg.startVolume, own, true) })}</span>
        <span>
          {pill.scaleLive?.removed && keg.leftContents === undefined
            ? t('Lifted off')
            : pct === null
              ? t('Waiting for readings')
              : t('{amount} left', { amount: u.volumeText(left, own) })}
        </span>
        <span>{t('{amount} poured', { amount: u.volumeText(poured, own) })}</span>
      </div>
    </div>
  );
}

/**
 * Changing the settings of a device with something on it: put right for what's on it, or another keg (or cylinder), in
 * which case that one is over and keeps the settings it had.
 */
export function DifferentKeg({ keg, checked, onChange }: { keg: Keg; checked: boolean; onChange: (on: boolean) => void }) {
  const cylinder = kegKind(keg) === 'co2';
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {cylinder ? t('It’s a different cylinder') : t('It’s a different keg')}
        <small>
          {cylinder
            ? t('{name} goes with the earlier cylinders, as it was. Leave this off to put its settings right.', { name: kegName(keg) })
            : t('{name} is marked empty and stays as it was. Leave this off to put its settings right.', { name: kegName(keg) })}
        </small>
      </span>
    </label>
  );
}
