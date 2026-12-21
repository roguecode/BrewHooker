import { useMemo, type CSSProperties } from 'react';
import type { Pill } from '@rapthooker/shared';
import { useLive } from '../../live';
import { useUnits, volumeNumber } from '../../units';
import { useCardHistory, useCardRange } from '../../hooks';
import { href } from '../../router';
import { num, signalQuality, timeAgo, useNow } from '../../format';
import { t } from '../../i18n';
import { Icon } from '../../components/Icon';
import { Sparkline } from '../../components/Sparkline';
import { SignalBars } from '../../components/ui';
import { pillStatus } from './PillRow';
import { ThermometerBadge } from './ThermometerCard';
import { KegBar, KegStrip } from '../devices/keg';
import { capacityLitres, CONTAINER_LABELS, platformOf, rateText, scaleFlags, scaleSeries, weightParts } from '../devices/scale';

/**
 * A platform of a RogueBrew Scale on the dashboard: what's left in the CO2 cylinder or keg on it (or the beer on tap),
 * a chart of it, and how fast it's going.
 */
export function ScaleCard({ pill }: { pill: Pill }) {
  const u = useUnits();
  const { cachedAt } = useLive();
  const now = useNow(15_000);
  const range = useCardRange(pill);
  const { history } = useCardHistory(pill, range);
  const r = pill.live.latest;
  const p = platformOf(pill);
  const live = pill.scaleLive ?? null;
  const keg = p.container === 'keg';
  const litres = capacityLitres(p);
  const vScale = u.volumeScale(pill.servingUnit);
  const status = pillStatus(pill, cachedAt);
  const signal = signalQuality(pill.live.rssi);
  const flags = scaleFlags(pill);
  const line = useMemo(() => (history ? scaleSeries(history, p, keg && litres !== null) : null), [history, p, keg, litres]);
  const left = weightParts(u, r?.contents);

  return (
    <article className={`panel pill-card${pill.live.online ? '' : ' offline'}`} style={{ '--pill': pill.color } as CSSProperties}>
      <div className="pill-card-head">
        <ThermometerBadge color={pill.color} size={46} offline={!pill.live.online} icon={keg ? 'beer' : 'scale'} />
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
        {pill.keg ? <span className="chip brew">{t('On tap')}</span> : <span className="chip">{t(CONTAINER_LABELS[p.container])}</span>}
      </div>

      {flags.length > 0 && (
        <div className="chips">
          {flags.map((f) => (
            <span key={f.label} className={`chip ${f.tone}`} title={f.title}>
              <Icon name="alert" size={12} /> {f.label}
            </span>
          ))}
        </div>
      )}

      {pill.keg ? (
        <KegStrip keg={pill.keg} pill={pill} />
      ) : (
        <>
          <div className="big-readings">
            <div>
              <div className="reading-label">{keg ? t('In the keg') : t('Left')}</div>
              {keg && litres !== null ? (
                <div className="gravity-value">
                  {volumeNumber(vScale, r?.volume)}
                  <span className="unit">{t('of {amount}', { amount: u.volumeText(litres, pill.servingUnit, true) })}</span>
                </div>
              ) : (
                <div className="gravity-value">
                  {left.value}
                  <span className="unit">
                    {p.capacityG > 0 ? t('{unit} of {amount}', { unit: left.unit, amount: u.weightText(p.capacityG, 1) }) : left.unit}
                  </span>
                </div>
              )}
            </div>
            <div className="temp-value">
              {r?.fill == null ? '–' : `${num(r.fill, 0)}%`}
              <div className="reading-label">{t('Full')}</div>
            </div>
          </div>
          <KegBar fill={r?.fill} color={pill.color} low={p.lowPct} label={t('How full it is')} />
        </>
      )}

      {history && line && history.ts.length > 1 && (
        <Sparkline
          ts={history.ts}
          values={line}
          color={pill.color}
          from={range.from}
          to={Math.max(history.to, Date.now())}
          minSpan={keg && litres !== null ? 1 : 200}
        />
      )}

      <div className="mini-stats">
        <div className="mini-stat" title={t('Everything on the platform, the container too')}>
          <span className="k">
            <Icon name="scale" size={12} /> {t('Weight')}
          </span>
          <span className="num">{u.weightText(r?.weight)}</span>
        </div>
        <div className="mini-stat" title={t('How fast it has been getting lighter lately, when nothing is being poured')}>
          <span className="k">
            <Icon name="activity" size={12} /> {t('Loss')}
          </span>
          <span className={`num${live?.leak ? ' low' : ''}`}>{rateText(u, live?.lossRate)}</span>
        </div>
        <div className="mini-stat" title={live?.day?.since ? t('Since {time}', { time: timeAgo(live.day.since, now) }) : undefined}>
          <span className="k">
            <Icon name="clock" size={12} /> {t('Today')}
          </span>
          <span className="num">{live?.day ? u.weightText(live.day.usedG) : '–'}</span>
        </div>
        <div className="mini-stat" title={signal ? t('{rssi} dBm Wi-Fi signal', { rssi: signal.rssi }) : undefined}>
          <span className="k">
            <Icon name="wifi" size={12} /> {t('Signal')}
          </span>
          <span className={`signal-quality ${signal?.quality ?? ''}`}>{signal ? signal.label : '–'}</span>
          <SignalBars rssi={pill.live.rssi} />
        </div>
      </div>
    </article>
  );
}
