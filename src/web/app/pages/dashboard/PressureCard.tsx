import { useMemo, type CSSProperties } from 'react';
import type { Pill } from '@rapthooker/shared';
import { useLive } from '../../live';
import { useUnits } from '../../units';
import { useCardHistory, useCardRange } from '../../hooks';
import { href } from '../../router';
import { signalQuality, timeAgo, timeUntil, useNow } from '../../format';
import { t } from '../../i18n';
import { Icon } from '../../components/Icon';
import { Sparkline } from '../../components/Sparkline';
import { SignalBars } from '../../components/ui';
import { caughtPercent } from '../pill/Tiles';
import { pillStatus } from './PillRow';
import { rangeOf, ThermometerBadge } from './ThermometerCard';

/** A RAPT Pressure Controller on the dashboard: its pressure, a chart of it (and the temperature), and its temperature. */
export function PressureCard({ pill }: { pill: Pill }) {
  const u = useUnits();
  const { cachedAt } = useLive();
  const now = useNow(15_000);
  const range = useCardRange(pill);
  const { history } = useCardHistory(pill, range);
  const r = pill.live.latest;
  const signal = signalQuality(pill.live.rssi);
  const status = pillStatus(pill, cachedAt);
  const day = useMemo(() => rangeOf(history?.pressure), [history]);
  const pct = caughtPercent(pill.live.caught);
  const next = pill.live.lastReadingAt && pill.live.intervalSec ? pill.live.lastReadingAt + pill.live.intervalSec * 1000 : null;

  return (
    <article className={`panel pill-card${pill.live.online ? '' : ' offline'}`} style={{ '--pill': pill.color } as CSSProperties}>
      <div className="pill-card-head">
        <ThermometerBadge color={pill.color} size={46} offline={!pill.live.online} icon="gauge" />
        <div style={{ minWidth: 0, flex: 1 }}>
          <h2>
            <a className="card-link" href={href.pill(pill.id)}>
              {pill.name}
            </a>
          </h2>
          <div className="sub">
            <span className={`status-dot${status.on ? ' on' : ''}`} aria-hidden="true" />
            {status.label} · {timeAgo(pill.live.lastReadingAt, now)}
          </div>
        </div>
        <span className="chip">{t('Pressure Controller')}</span>
      </div>

      <div className="big-readings">
        <div>
          <div className="reading-label">{t('Pressure')}</div>
          <div className="gravity-value">
            {r?.pressure == null ? '–' : u.pressureNumber(u.pressureValue(r.pressure))}
            <span className="unit">{u.pressureLabel}</span>
          </div>
        </div>
        <div className="temp-value">
          {r ? u.tempText(r.temperature) : '–'}
          <div className="reading-label">{t('Temperature')}</div>
        </div>
      </div>

      {history?.pressure && history.ts.length > 1 && (
        <Sparkline
          ts={history.ts}
          values={history.pressure}
          secondary={history.temperature}
          color={pill.color}
          from={range.from}
          to={Math.max(history.to, Date.now())}
          minSpan={14}
          secondaryMinSpan={3}
        />
      )}

      <div className="mini-stats">
        <div className="mini-stat" title={signal ? t('{rssi} dBm at the hub', { rssi: signal.rssi }) : undefined}>
          <span className="k">
            <Icon name="signal" size={12} /> {t('Signal')}
          </span>
          <span className={`signal-quality ${signal?.quality ?? ''}`}>{signal ? signal.label : '–'}</span>
          <SignalBars rssi={pill.live.rssi} />
        </div>
        <div className="mini-stat">
          <span className="k">
            <Icon name="activity" size={12} /> {t('Last 24 h')}
          </span>
          <span className="num">
            {day ? `${u.pressureNumber(u.pressureValue(day.min))}–${u.pressureNumber(u.pressureValue(day.max))} ${u.pressureLabel}` : '–'}
          </span>
        </div>
        <div className="mini-stat">
          <span className="k">
            {/* i18n: the share of the expected readings that arrived */}
            <Icon name="check" size={12} /> {t('Caught')}
          </span>
          {pct === null ? '–' : `${pct}%`}
        </div>
        <div className="mini-stat">
          <span className="k">
            <Icon name="clock" size={12} /> {t('Next')}
          </span>
          {pill.live.online && !cachedAt ? timeUntil(next, now) : '–'}
        </div>
      </div>
    </article>
  );
}
