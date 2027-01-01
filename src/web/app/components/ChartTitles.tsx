import { useStored, parseFlag, serializeFlag } from '../storage';
import { t } from '../i18n';
import { Icon } from './Icon';

const SHOW_KEY = 'rapthooker.chart.titles';

/** On unless turned off. */
const parseShown = (raw: string | null): boolean => raw === null || parseFlag(raw);

/** Whether charts name events that lasted a while in bars above the plot (on unless turned off in this browser). */
export function useShowTitles(): [boolean, (on: boolean) => void] {
  return useStored(SHOW_KEY, parseShown, serializeFlag);
}

/** The chart option that names events that lasted a while in bars above the plot, rather than in small labels on it. */
export function TitlesToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      className={`chip${on ? ' on' : ''}`}
      aria-pressed={on}
      title={
        on ? t('Events with an end are named in bars above the chart.') : t('Turn on to name events with an end in bars above the chart.')
      }
      onClick={() => onChange(!on)}
    >
      <Icon name="list" size={12} /> {t('Title bars')}
    </button>
  );
}
