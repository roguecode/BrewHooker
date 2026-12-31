import { useState } from 'react';
import { isRaptController, isRaptEncrypted, measuresGravity, measuresPressure, parseScaleAddress, type Pill } from '@rapthooker/shared';
import { useLive } from '../../live';
import { useUnits, volumeNumber } from '../../units';
import { num, timeAgo, timeUntil, useNow } from '../../format';
import { Icon } from '../../components/Icon';
import { ImageLinkButton } from '../../components/ImageLink';
import { PillFigure } from '../../components/PillFigure';
import { OwnerOnly } from '../../components/ui';
import { t } from '../../i18n';
import { ScreenChips } from '../screens';
import { badgeIconFor, ThermometerBadge } from '../dashboard/ThermometerCard';
import { KegBar, vesselOf } from '../devices/keg';
import { capacityLitres, platformOf, weightParts } from '../devices/scale';
import { BrewPanel } from './BrewPanel';
import { ChamberPillsPanel } from './ChamberHistory';
import { KegPanel } from './KegPanel';
import { ScalePlatformPanel } from './ScalePanel';
import { DataPanel } from './Tiles';
import { HistoryPanel } from './HistoryPanel';
import { PillSettings } from './PillSettings';
import './pill.css';

export function PillPage({ id }: { id: string }) {
  const { pills, loaded } = useLive();
  const pill = pills.find((p) => p.id === id);
  if (!loaded) return <div className="skeleton" style={{ height: '20rem' }} />;
  if (!pill) {
    return (
      <div className="panel empty">
        <h2>{t('Device not found')}</h2>
        <p>{t('It may have been removed.')}</p>
        <a className="btn" href="#/">
          {t('Back to the dashboard')}
        </a>
      </div>
    );
  }
  return <PillView pill={pill} />;
}

/**
 * A scale's settings and its chart: the chart first, like other devices, once it's been set up. That's decided when the
 * page opens, so nothing moves while it's being calibrated.
 */
function ScaleAndHistory({ pill }: { pill: Pill }) {
  const [setUp] = useState(() => pill.scale?.calibrated === true);
  const history = <HistoryPanel key="history" pill={pill} />;
  return (
    <>
      {setUp && history}
      <ScalePlatformPanel key="scale" pill={pill} />
      {!setUp && history}
    </>
  );
}

function PillView({ pill }: { pill: Pill }) {
  const u = useUnits();
  const now = useNow(10_000);
  const { isOwner } = useLive();
  const r = pill.live.latest;
  const g = u.gravityParts(r?.gravity);
  const next = pill.live.lastReadingAt && pill.live.intervalSec ? pill.live.lastReadingAt + pill.live.intervalSec * 1000 : null;
  // A thermometer, Pressure Controller or Laser Level: no gravity, so no brews either.
  const thermometer = !measuresGravity(pill.kind);
  const laser = pill.kind === 'laser-level';
  const scale = pill.kind === 'scale';
  const platform = scale ? platformOf(pill) : null;
  const litres = platform ? capacityLitres(platform) : null;
  const pressure = measuresPressure(pill.kind);

  return (
    <div className="page pill-page">
      <div>
        <div className="pill-page-top">
          <a className="back" href="#/">
            <Icon name="left" size={16} /> {t('All devices')}
          </a>
          <div className="pill-page-tools">
            <ScreenChips pillId={pill.id} />
            <ImageLinkButton pill={pill} />
          </div>
        </div>
        <div className="panel hero" style={{ '--pill': pill.color } as React.CSSProperties}>
          {thermometer ? (
            <ThermometerBadge
              color={pill.color}
              size={92}
              offline={!pill.live.online}
              icon={scale && platform?.container === 'keg' ? 'beer' : badgeIconFor(pill.kind)}
            />
          ) : (
            <PillFigure color={pill.color} tilt={r?.tilt} size={92} offline={!pill.live.online} />
          )}
          <div style={{ minWidth: 0 }}>
            <div className="row">
              <h1>{pill.name}</h1>
              {pill.archived && <span className="chip warning">{t('Archived')}</span>}
              {r && !r.plausible && (
                <span className="chip warning" title={t("The latest reading doesn't look like the pill is floating")}>
                  <Icon name="alert" size={12} /> {t('Not floating?')}
                </span>
              )}
            </div>
            <div className="meta">
              <span className="row" style={{ gap: '0.35rem' }}>
                <span className={`status-dot${pill.live.online ? ' on' : ''}`} /> {pill.live.online ? t('Online') : t('Offline')}
              </span>
              <span>{t('Last reading {time}', { time: timeAgo(pill.live.lastReadingAt, now) })}</span>
              {/* i18n: when the next reading is due, e.g. "Next in 5 min" */}
              {pill.live.online && next && <span>{t('Next {time}', { time: timeUntil(next, now) })}</span>}
              <span className="num">
                {pill.kind === 'pill' || isRaptEncrypted(pill.kind)
                  ? `RAPT ID ${pill.raptId}`
                  : scale
                    ? (parseScaleAddress(pill.address)?.board ?? pill.address)
                    : pill.address}
              </span>
            </div>
          </div>
          <div className="hero-figures">
            {platform ? (
              <>
                <div>
                  <div className="reading-label">{litres !== null ? t('In the keg') : t('Left')}</div>
                  {litres !== null ? (
                    <div className="gravity-value">
                      {volumeNumber(u.volumeScale(pill.servingUnit), r?.volume)}
                      <span className="unit">{t('of {amount}', { amount: u.volumeText(litres, pill.servingUnit, true) })}</span>
                    </div>
                  ) : (
                    <div className="gravity-value">
                      {weightParts(u, r?.contents).value}
                      <span className="unit">
                        {platform.capacityG > 0
                          ? t('{unit} of {amount}', { unit: u.weightLabel, amount: u.weightText(platform.capacityG, 1) })
                          : u.weightLabel}
                      </span>
                    </div>
                  )}
                  <KegBar fill={r?.fill} color={pill.color} low={platform.lowPct} label={t('How full it is')} />
                </div>
                <div>
                  <div className="reading-label">{t('Full')}</div>
                  <div className="temp-value">{r?.fill == null ? '–' : `${num(r.fill, 0)}%`}</div>
                </div>
              </>
            ) : laser ? (
              <>
                <div>
                  <div className="reading-label">{t('In the keg')}</div>
                  <div className="gravity-value">
                    {volumeNumber(u.volumeScale(pill.servingUnit), r?.volume)}
                    <span className="unit">
                      {t('of {amount}', { amount: u.volumeText(vesselOf(pill).capacity, pill.servingUnit, true) })}
                    </span>
                  </div>
                  <KegBar fill={r?.fill} color={pill.color} />
                </div>
                <div>
                  <div className="reading-label">{t('Full')}</div>
                  <div className="temp-value">{r?.fill == null ? '–' : `${num(r.fill, 0)}%`}</div>
                </div>
              </>
            ) : pressure ? (
              <div>
                <div className="reading-label">{t('Pressure')}</div>
                <div className="gravity-value">
                  {r?.pressure == null ? '–' : u.pressureNumber(u.pressureValue(r.pressure))}
                  <span className="unit">{u.pressureLabel}</span>
                </div>
              </div>
            ) : thermometer ? (
              <div>
                <div className="reading-label">{t('Temperature')}</div>
                <div className="gravity-value">
                  {r && r.temperature !== null ? u.tempNumber(u.tempValue(r.temperature)) : '–'}
                  <span className="unit">{u.tempLabel}</span>
                </div>
              </div>
            ) : (
              <>
                <div>
                  <div className="reading-label">
                    {t('Gravity')}
                    {pill.model.gravitySource === 'tilt' ? ` · ${t('from tilt')}` : ''}
                    {pill.model.smoothing !== 'off' ? ` · ${t('smoothed')}` : ''}
                  </div>
                  <div className="gravity-value">
                    {g.main}
                    <span className="tail">{g.tail}</span>
                    <span className="unit">{g.unit}</span>
                  </div>
                </div>
                <div>
                  <div className="reading-label">{t('Temperature')}</div>
                  <div className="temp-value">{r ? u.tempText(r.temperature) : '–'}</div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {!thermometer && r && !r.plausible && (
        <div className="notice warning" role="status">
          <Icon name="alert" />
          <p>
            <strong>{t('This reading looks wrong: is the pill floating?')}</strong>{' '}
            {t("It isn't used for brew stats, gravity alerts or (by default) webhooks.")}
          </p>
        </div>
      )}
      {isRaptEncrypted(pill.kind) && pill.thingNameFits === false && (
        <div className="notice warning" role="status">
          <Icon name="alert" />
          <p>
            <strong>{t("This thingName doesn't fit the device.")}</strong>{' '}
            {t(
              "The hub hears it but can't read what it sends, so nothing is recorded. Copy the page source from its own page on brew.rapt.io (not a Pill's) and paste it under Update thingName in the settings below.",
            )}
          </p>
        </div>
      )}
      {!thermometer && <BrewPanel pill={pill} />}
      {(laser || (platform && platform.container !== 'other') || pill.keg || pill.cylinder) && <KegPanel pill={pill} />}
      {isRaptController(pill.kind) && <ChamberPillsPanel pill={pill} />}
      {scale ? <ScaleAndHistory key={pill.id} pill={pill} /> : <HistoryPanel pill={pill} />}
      <DataPanel pill={pill} now={now} />
      {isOwner ? <PillSettings pill={pill} /> : <OwnerOnly isOwner={false}>{null}</OwnerOnly>}
    </div>
  );
}
