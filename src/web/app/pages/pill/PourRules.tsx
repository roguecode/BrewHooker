import { useId, useMemo } from 'react';
import { DEFAULT_PLATFORM, type ScalePlatform, type ScalePlatformPatch } from '@rapthooker/shared';
import { useUnits } from '../../units';
import { t } from '../../i18n';
import { plain, typedNumber } from '../devices/scale';

/** How pours are counted, as typed: `gap` in seconds, the rest in the unit pours are shown in. */
export interface PourForm {
  gap: string;
  drink: string;
  purge: string;
  pour: string;
}

export const USUAL_POURS = ['gap', 'drink', 'purge', 'pour'] as const satisfies readonly (keyof PourForm)[];

/** What the firmware starts with. */
const USUAL = { gap: DEFAULT_PLATFORM.purgeGapS, drink: 600, purge: DEFAULT_PLATFORM.purgeMaxG, pour: DEFAULT_PLATFORM.pourMinG };

/**
 * A platform's settings for how pours are counted, to type in. The scale keeps the small ones in grams: they're shown as
 * what that is of what's in the keg, except the usual ones, which are round numbers of either.
 */
export function usePourRules(p: ScalePlatform): {
  shown: PourForm;
  usual: PourForm;
  /** The setting for what's typed in a box, for a beer of this density. */
  patch: (key: keyof PourForm, typed: string, density: number) => ScalePlatformPatch;
} {
  const u = useUnits();
  const { purgeGapS, drinkMaxMl, purgeMaxG, pourMinG, density } = p;
  return useMemo(() => {
    const text = (ml: number) => plain(u.pourValue(ml), u.pourDecimals);
    const usual = { gap: String(USUAL.gap), drink: text(USUAL.drink), purge: text(USUAL.purge), pour: text(USUAL.pour) };
    return {
      usual,
      shown: {
        gap: String(purgeGapS),
        drink: text(drinkMaxMl ?? USUAL.drink),
        purge: text(purgeMaxG === USUAL.purge ? USUAL.purge : purgeMaxG / density),
        pour: text(pourMinG === USUAL.pour ? USUAL.pour : pourMinG / density),
      },
      patch: (key, typed, density) => {
        const v = typedNumber(typed);
        const ml = typed === usual[key] ? USUAL[key] : u.pourFromDisplay(v);
        const g = typed === usual[key] ? USUAL[key] : Math.round(ml * density * 10) / 10;
        if (key === 'gap') return { purgeGapS: Math.round(v) };
        if (key === 'drink') return { drinkMaxMl: Math.round(ml) };
        return key === 'purge' ? { purgeMaxG: g } : { pourMinG: g };
      },
    };
  }, [u, purgeGapS, drinkMaxMl, purgeMaxG, pourMinG, density]);
}

/** How a keg's pours are counted. Few will need to change it, so it's closed to begin with. */
export function PourRules({
  form,
  usual,
  drinks,
  disabled,
  onChange,
}: {
  form: PourForm;
  usual: PourForm;
  /** The scale says which pours were one drink. */
  drinks: boolean;
  disabled: boolean;
  onChange: (form: Partial<PourForm>) => void;
}) {
  const u = useUnits();
  const id = useId();
  const unit = u.pourLabel;
  const field = (key: keyof PourForm, label: string, hint?: string) => (
    <label className="field" htmlFor={`${id}${key}`}>
      <span>{label}</span>
      <input
        id={`${id}${key}`}
        className="input num"
        inputMode={key === 'gap' ? 'numeric' : 'decimal'}
        value={form[key]}
        onChange={(e) => onChange({ [key]: e.target.value })}
      />
      <span className="hint">
        {hint ? `${hint} ` : ''}
        {/* i18n: a setting's default, under its box */}
        {t('Usually {value}.', { value: usual[key] })}
      </span>
    </label>
  );
  return (
    <details className="pour-rules">
      <summary>{t('How pours are counted')}</summary>
      <fieldset className="stack" disabled={disabled}>
        <p className="hint" style={{ marginTop: 0 }}>
          {drinks
            ? t('Each time the tap opens and closes is a pour. Pours close together are counted as one drink.')
            : t('Each time the tap opens and closes is a pour.')}{' '}
          {t('Most people won’t need to change these, and changes only affect pours from then on.')}
        </p>
        <div className="form-grid">
          {drinks ? (
            <>
              {field('gap', t('Same drink if the next pour starts within (seconds)'))}
              {field('drink', t('Biggest drink ({unit})', { unit }), t('More than this starts another.'))}
              {field(
                'purge',
                t('Small pour, up to ({unit})', { unit }),
                t('It tops up a drink, or purges the line before one. 0 turns that off.'),
              )}
            </>
          ) : (
            <>
              {field(
                'purge',
                t('Purge up to ({unit})', { unit }),
                t('A small pour just before another purges the line for it. 0 turns that off.'),
              )}
              {field('gap', t('It’s a purge if the next pour starts within (seconds)'))}
            </>
          )}
          {field('pour', t('Ignore anything under ({unit})', { unit }))}
        </div>
        <div className="row">
          <button type="button" className="btn small ghost" onClick={() => onChange(usual)}>
            {t('Back to the usual ones')}
          </button>
        </div>
      </fieldset>
    </details>
  );
}
