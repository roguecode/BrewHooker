import { useId } from 'react';
import { ABV_FORMULAS, type AbvFormula } from '@rapthooker/shared';
import { useLive } from '../../live';
import { t } from '../../i18n';
import { formulaOf } from './brewText';

/** Picks a brew's ABV formula: one of its own, or (null) whichever the hub uses. */
export function AbvFormulaField({ value, onChange }: { value: AbvFormula | null; onChange: (v: AbvFormula | null) => void }) {
  const { hub } = useLive();
  const id = useId();
  const hubs = formulaOf(hub.abvFormula);
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {t('ABV formula')}
      </label>
      <select id={id} className="select" value={value ?? ''} onChange={(e) => onChange((e.target.value || null) as AbvFormula | null)}>
        <option value="">{t("The hub's: {formula}", { formula: t(hubs.label) })}</option>
        {ABV_FORMULAS.map((f) => (
          <option key={f.id} value={f.id}>
            {t(f.label)}
          </option>
        ))}
      </select>
      <code className="formula">ABV = {(value ? formulaOf(value) : hubs).formula}</code>
    </div>
  );
}
