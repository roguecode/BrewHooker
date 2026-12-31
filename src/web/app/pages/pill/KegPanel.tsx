import { useEffect, useRef, useState } from 'react';
import type { Keg, Pill } from '@rapthooker/shared';
import { api, errorText } from '../../api';
import { useLive, useLiveMessages } from '../../live';
import { useUnits } from '../../units';
import { href } from '../../router';
import { dateOnly, dateTime, days, fixed, useNow } from '../../format';
import { Icon } from '../../components/Icon';
import { CollapsiblePanel, usePanelOpen } from '../../components/CollapsiblePanel';
import { Confirm } from '../../components/ui';
import { t } from '../../i18n';
import { kegKind, kegLevels, kegName } from '../devices/keg';
import { KegModal } from './KegDialog';

/** How long after kegging up the fullest reading counts as how much went in (as the hub works it out). */
const START_WINDOW_MS = 6 * 3_600_000;

/** A device's kegs (and cylinders), newest first; null until they've loaded. */
export function useKegs(pillId: string | null): Keg[] | null {
  const [kegs, setKegs] = useState<Keg[] | null>(null);
  // Fetched again after a disconnection, or if one changed while they were on their way.
  const [again, setAgain] = useState(0);
  const loading = useRef(false);
  useEffect(() => {
    if (!pillId) return;
    let live = true;
    loading.current = true;
    api
      .kegs(pillId)
      .then((list) => live && setKegs(list))
      .catch(() => live && setKegs((had) => had ?? []))
      .finally(() => {
        if (live) loading.current = false;
      });
    return () => {
      live = false;
    };
  }, [pillId, again]);
  useLiveMessages((msg) => {
    const mine = (msg.type === 'keg' && msg.keg.pillId === pillId) || (msg.type === 'keg-removed' && msg.pillId === pillId);
    if (msg.type === 'hello' || (mine && loading.current)) setAgain((n) => n + 1);
    if (msg.type === 'keg' && msg.keg.pillId === pillId) {
      setKegs((list) => (list ? [msg.keg, ...list.filter((k) => k.id !== msg.keg.id)].sort((a, b) => b.keggedAt - a.keggedAt) : list));
    } else if (msg.type === 'keg-removed' && msg.pillId === pillId) {
      setKegs((list) => list?.filter((k) => k.id !== msg.kegId) ?? list);
    }
  });
  return kegs;
}

/**
 * The beer kegged up on a Laser Level or a scale (or the CO2 cylinder put on one): how much of it is left, and the ones
 * before it.
 */
export function KegPanel({ pill }: { pill: Pill }) {
  const { isOwner, toast } = useLive();
  const u = useUnits();
  const now = useNow(60_000);
  const [open, toggle] = usePanelOpen('pill.keg', true);
  const [editing, setEditing] = useState<Keg | 'new' | null>(null);
  const [emptying, setEmptying] = useState<Keg | null>(null);
  const [deleting, setDeleting] = useState<Keg | null>(null);
  const kegs = useKegs(pill.id);
  const keg = pill.keg ?? pill.cylinder ?? null;
  const cylinder = keg ? kegKind(keg) === 'co2' : pill.scale?.container === 'co2';
  const own = pill.servingUnit;
  const canEdit = isOwner && !pill.archived;

  const earlier = (kegs ?? []).filter((k) => k.endedAt !== null);
  const levels = keg && !cylinder ? kegLevels(keg, pill.live.latest?.volume) : null;
  const started = keg?.startContents ?? null;
  const left = pill.live.latest?.contents ?? null;
  const weighed = pill.live.latest?.weighedVolume;
  const settling = keg !== null && now - keg.keggedAt < START_WINDOW_MS;
  const earlierTitle = earlier.every((k) => kegKind(k) === 'co2') ? t('Earlier cylinders') : t('Earlier kegs');
  const wentIn = (k: Keg) =>
    kegKind(k) === 'co2'
      ? k.startContents == null
        ? null
        : t('{amount} of CO2', { amount: u.weightText(k.startContents) })
      : k.startVolume === null
        ? null
        : t('Kegged {amount}', { amount: u.volumeText(k.startVolume, own, true) });

  const earlierList = earlier.length > 0 && (
    <div className="stack" style={{ gap: '0.3rem' }}>
      <h3 className="subhead">{earlierTitle}</h3>
      <ul className="list" aria-label={earlierTitle}>
        {earlier.map((k) => (
          <li key={k.id} className="list-item">
            <div className="grow">
              <h4>
                {kegName(k)}
                {k.style && <span className="muted"> · {k.style}</span>}
              </h4>
              <p>
                {[
                  t('{from} to {to}', { from: dateOnly(k.keggedAt), to: dateOnly(k.endedAt) }),
                  wentIn(k),
                  k.abv === null ? null : t('{abv}% ABV', { abv: fixed(k.abv, 1) }),
                  k.container?.name && k.container.name !== kegName(k) ? k.container.name : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
            {canEdit && (
              <div className="row" style={{ gap: '0.3rem' }}>
                <button
                  type="button"
                  className="btn small ghost"
                  title={t('Edit')}
                  aria-label={t('Edit {name}', { name: kegName(k) })}
                  onClick={() => setEditing(k)}
                >
                  <Icon name="pencil" size={14} />
                </button>
                <button
                  type="button"
                  className="btn small ghost danger"
                  title={t('Delete')}
                  aria-label={t('Delete {name}', { name: kegName(k) })}
                  onClick={() => setDeleting(k)}
                >
                  <Icon name="trash" size={14} />
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );

  const lead = keg
    ? [
        keg.style,
        cylinder
          ? t('put on {date} ({days} ago)', { date: dateTime(keg.keggedAt), days: days(now - keg.keggedAt) })
          : t('kegged {date} ({days} ago)', { date: dateTime(keg.keggedAt), days: days(now - keg.keggedAt) }),
        keg.container?.name && keg.container.name !== kegName(keg) ? keg.container.name : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <>
      {keg ? (
        <CollapsiblePanel
          open={open}
          onToggle={toggle}
          title={
            <>
              <Icon name={cylinder ? 'scale' : 'beer'} /> {kegName(keg)}
            </>
          }
          badges={<span className="chip brew">{cylinder ? t('In use') : t('On tap')}</span>}
          lead={lead}
          actions={
            <>
              {keg.brewId && (
                <a className="btn small" href={href.brew(keg.brewId)}>
                  {/* i18n: a link to the brew a kegged beer came from */}
                  {t('Its brew')} <Icon name="right" size={16} />
                </a>
              )}
              {canEdit && (
                <>
                  <button type="button" className="btn small" onClick={() => setEditing(keg)}>
                    <Icon name="pencil" size={14} /> {t('Edit')}
                  </button>
                  {cylinder ? (
                    <button type="button" className="btn small" onClick={() => setEditing('new')}>
                      <Icon name="swap" size={14} /> {t('New cylinder')}
                    </button>
                  ) : (
                    <>
                      <button type="button" className="btn small" onClick={() => setEditing('new')}>
                        <Icon name="plus" size={14} /> {t('Keg up')}
                      </button>
                      <button type="button" className="btn small danger" onClick={() => setEmptying(keg)}>
                        <Icon name="stop" size={14} /> {t('Keg empty')}
                      </button>
                    </>
                  )}
                </>
              )}
            </>
          }
        >
          <div className="stack">
            {levels ? (
              <div className="stat-row">
                <Stat k={t('Went in')} v={u.volumeText(keg.startVolume, own, true)} />
                <Stat k={t('Left')} v={u.volumeText(levels.left, own)} />
                <Stat k={t('Poured')} v={u.volumeText(levels.poured, own)} />
                <Stat k="ABV" v={keg.abv === null ? '–' : fixed(keg.abv, 1)} s={keg.abv === null ? undefined : '%'} />
              </div>
            ) : (
              <div className="stat-row">
                <Stat k={t('Started with')} v={u.weightText(started)} />
                <Stat k={t('Left')} v={u.weightText(left)} />
                <Stat k={t('Used')} v={u.weightText(started !== null && left !== null ? Math.max(0, started - left) : null)} />
                <Stat k={t('On for')} v={days(now - keg.keggedAt)} />
              </div>
            )}
            {keg.leftContents !== undefined && (
              <p className="hint" style={{ margin: 0 }}>
                {weighed == null
                  ? t('What’s left is worked out from the pours.')
                  : t('What’s left is worked out from the pours. The scale itself reads {amount}.', { amount: u.volumeText(weighed, own) })}
              </p>
            )}
            {keg.waiting && (
              <p className="hint" role="status" style={{ margin: 0 }}>
                {t('The scale hasn’t got this yet. It’s sent once the scale can take it.')}
              </p>
            )}
            {settling && !cylinder && (
              <p className="hint" style={{ margin: 0 }}>
                {t('How much went in is the fullest the keg reads in the 6 hours after kegging up, so fill it before or after.')}
              </p>
            )}
            {earlierList}
          </div>
        </CollapsiblePanel>
      ) : (
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>
                <Icon name={cylinder ? 'scale' : 'beer'} /> {cylinder ? t('Cylinder') : t('Keg')}
              </h2>
              <p>
                {cylinder
                  ? t('Press New cylinder whenever you change it, to see how much of each one you’ve used.')
                  : t('Nothing is kegged up here. Keg up a beer to keep track of how much of it is left.')}
              </p>
            </div>
            {canEdit && (
              <div className="row">
                <button type="button" className="btn primary" onClick={() => setEditing('new')}>
                  <Icon name="plus" size={16} /> {cylinder ? t('New cylinder') : t('Keg up')}
                </button>
              </div>
            )}
          </div>
          {earlierList}
        </section>
      )}
      {editing && <KegModal pill={pill} keg={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {emptying && (
        <Confirm
          title={t('Is "{name}" empty?', { name: kegName(emptying) })}
          body={<p>{t('It moves to the earlier kegs. {device} carries on recording either way.', { device: pill.name })}</p>}
          confirm={t('Keg empty')}
          danger
          onClose={() => setEmptying(null)}
          onConfirm={async () => {
            try {
              await api.endKeg(emptying.id);
              toast({ tone: 'success', title: t('Keg emptied'), body: t('{name} has been saved.', { name: kegName(emptying) }) });
            } catch (err) {
              toast({ tone: 'error', title: t("Couldn't empty the keg"), body: errorText(err) });
            }
          }}
        />
      )}
      {deleting && (
        <Confirm
          title={t('Delete "{name}"?', { name: kegName(deleting) })}
          body={<p>{t("Only the keg's details are deleted: {device}'s readings stay.", { device: pill.name })}</p>}
          confirm={t('Delete')}
          danger
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            try {
              await api.deleteKeg(deleting.id);
            } catch (err) {
              toast({ tone: 'error', title: t("Couldn't delete it"), body: errorText(err) });
            }
          }}
        />
      )}
    </>
  );
}

function Stat({ k, v, s }: { k: string; v: string; s?: string }) {
  return (
    <div className="stat">
      <div className="k">{k}</div>
      <div className="v">
        {v}
        {s && <small>{s}</small>}
      </div>
    </div>
  );
}
