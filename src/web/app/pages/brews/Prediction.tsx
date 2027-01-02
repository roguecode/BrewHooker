import type { Brew, BrewPrediction, FinalGravitySource } from '@rapthooker/shared';
import { useLive } from '../../live';
import { useUnits } from '../../units';
import { t, tk } from '../../i18n';
import { CONFIDENCE_WORDS, finalGravityOf, finishText, formulaOf, STAGES } from './brewText';
import './brews.css';

export { abvOf, finalGravityOf, finishText, formulaOf, formulaWords, STAGES } from './brewText';

const CONFIDENCE: Record<BrewPrediction['confidence'], string> = {
  low: tk("A rough guess: the curve hasn't turned yet, or the readings are noisy."),
  medium: tk('Most of the drop is in: a fair guess.'),
  high: tk("The readings follow the curve closely and it's nearly there."),
};

const FG_FROM: Record<Exclude<FinalGravitySource, 'typed'>, string> = {
  cold_crash: tk('From the pill: its reading just before the cold crash'),
  last_reading: tk('From the pill: its last reading'),
};

/** A stat tile with the brew's final gravity (see finalGravityOf), saying where it's from. */
export function FinalGravityStat({ brew }: { brew: Brew }) {
  const u = useUnits();
  const fg = finalGravityOf(brew);
  const from = brew.stats.fgFrom ?? 'last_reading';
  return (
    <div className="stat" title={from === 'typed' ? undefined : t(FG_FROM[from])}>
      <div className="k">{t('Final gravity')}</div>
      <div className="v">
        {u.gravityText(fg)}
        {from !== 'typed' && fg !== null && <small>{t('auto')}</small>}
      </div>
    </div>
  );
}

export function StageChip({ brew }: { brew: Brew }) {
  const p = brew.stats.prediction;
  if (brew.endedAt !== null) return <span className="chip success">{t('Finished')}</span>;
  if (!p) return <span className="chip brew">{t('Fermenting')}</span>;
  const st = STAGES[p.stage];
  return (
    <span className={`chip ${st.chip}`} title={t(st.hint)}>
      {t(st.label)}
    </span>
  );
}

/**
 * Stat tiles for a running brew's prediction: stage, where it's heading and when it'll get there. A final gravity typed
 * in, or from before the cold crash, is shown rather than the predicted one.
 */
export function PredictionStats({ brew, now }: { brew: Brew; now: number }) {
  const u = useUnits();
  const p = brew.stats.prediction;
  if (brew.endedAt !== null) return null;
  const settled = finalGravityOf(brew) !== null;
  if (!p) {
    return (
      <>
        <div className="stat prediction-wait">
          <div className="k">{t('Prediction')}</div>
          <div className="small muted">
            {t('After 12 hours of readings and a start to the drop, BrewHooker predicts the FG and finish.')}
          </div>
        </div>
        {settled && <FinalGravityStat brew={brew} />}
      </>
    );
  }
  const st = STAGES[p.stage];
  return (
    <>
      <div className="stat" title={t(st.hint)}>
        <div className="k">{t('Stage')}</div>
        <div className="v">
          <span className={`stage-dot ${p.stage}`} />
          {t(st.label)}
        </div>
      </div>
      {settled ? (
        <FinalGravityStat brew={brew} />
      ) : (
        <div className="stat" title={t(CONFIDENCE[p.confidence])}>
          <div className="k">{p.stage === 'done' ? t('Final gravity') : t('Predicted FG')}</div>
          <div className="v">{p.stage === 'lag' ? '–' : u.gravityText(p.fg)}</div>
          <div className="small muted">
            {[
              p.stage === 'active' || p.stage === 'finishing' ? t(CONFIDENCE_WORDS[p.confidence]) : null,
              brew.targetFg !== null ? t('target {gravity}', { gravity: u.gravityText(brew.targetFg) }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
      )}
      <div className="stat">
        <div className="k">{p.stage === 'done' ? t('Finished') : t('Expected finish')}</div>
        <div className="v small-v">{finishText(p, now)}</div>
      </div>
    </>
  );
}

/** A brew's ABV formula: its own, or the hub's. */
export function useAbvFormula(brew: Brew | null | undefined) {
  const { hub } = useLive();
  return formulaOf(brew?.abvFormula ?? hub.abvFormula);
}
