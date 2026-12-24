import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CONTAINER_KINDS,
  parseScaleAddress,
  type ContainerKind,
  type Pill,
  type ScaleBoard,
  type ScaleEvent,
  type ScalePlatformPatch,
} from '@rapthooker/shared';
import { errorText } from '../../api';
import { useLive, useLiveMessages } from '../../live';
import { useUnits } from '../../units';
import { listText } from '../../validation';
import { dateTime, fixed, signalQuality, timeAgo, useNow } from '../../format';
import { href } from '../../router';
import { t, tp } from '../../i18n';
import { Icon } from '../../components/Icon';
import { CollapsiblePanel, usePanelOpen } from '../../components/CollapsiblePanel';
import { Confirm, SignalBars, Switch } from '../../components/ui';
import { scalesApi, type PlatformStatus } from '../devices/scalesApi';
import { entriesOf } from '../devices/drinks';
import { DifferentKeg, kegName } from '../devices/keg';
import { CONTAINER_LABELS, plain, platformOf, rateText, scaleFlags, typedNumber } from '../devices/scale';
import { PourRules, USUAL_POURS, usePourRules } from './PourRules';

const OZ = 28.349523125;
/** How often the platform is asked what's on it while it's being zeroed or calibrated (after each answer). */
const STATUS_EVERY_MS = 1_000;

/**
 * A scale's platform on its page: what's on it and when to warn, zeroing and calibrating it, what it noticed (pours,
 * refills, leaks...), and the scale itself.
 */
export function ScalePlatformPanel({ pill }: { pill: Pill }) {
  const { isOwner, scales } = useLive();
  const [open, toggle] = usePanelOpen('pill.scale', true);
  const at = parseScaleAddress(pill.address);
  const board = at ? scales.find((s) => s.id === at.board) : undefined;
  const flags = scaleFlags(pill);
  // Switched off on the scale (from here, or from another browser): it records nothing, and does nothing it's asked.
  const on = !board || !at || board.platforms.find((x) => x.index === at.index)?.enabled !== false;
  return (
    <CollapsiblePanel
      open={open}
      onToggle={toggle}
      className="scale-panel"
      title={
        <>
          <Icon name="scale" /> {t('Scale')}
        </>
      }
      badges={
        !open &&
        flags.length > 0 && (
          <>
            {flags.map((f) => (
              <span key={f.label} className={`chip ${f.tone}`}>
                <Icon name="alert" size={12} /> {f.label}
              </span>
            ))}
          </>
        )
      }
    >
      {flags.length > 0 && (
        <div className="chips">
          {flags.map((f) => (
            <span key={f.label} className={`chip ${f.tone}`} title={f.title}>
              <Icon name="alert" size={12} /> {f.label}
              {f.title && <span className="sr-only">: {f.title}</span>}
            </span>
          ))}
        </div>
      )}
      {!on && (
        <div className="notice">
          <Icon name="info" />
          <p>{t('This platform is switched off on the scale, so it records nothing. Switch it on under Platforms, below.')}</p>
        </div>
      )}
      <div className="grid two">
        <ContainerForm pill={pill} canEdit={isOwner && on && board?.state !== 'offline'} />
        {isOwner && on ? <Weigh pill={pill} offline={board?.state === 'offline'} updating={board?.updating === true} /> : <div />}
      </div>
      <hr className="divider" />
      <EventList pill={pill} />
      {board && (
        <>
          <hr className="divider" />
          <BoardSection board={board} pill={pill} isOwner={isOwner} />
        </>
      )}
    </CollapsiblePanel>
  );
}

/** What's on the platform: a CO2 cylinder, a keg or anything else, what it weighs empty, and when to warn. */
function ContainerForm({ pill, canEdit }: { pill: Pill; canEdit: boolean }) {
  const u = useUnits();
  const { toast, upsertPill } = useLive();
  const ids = {
    kind: useId(),
    empty: useId(),
    capacity: useId(),
    density: useId(),
    low: useId(),
    leak: useId(),
  };
  const p = platformOf(pill);
  const lb = u.weight === 'lb';
  const small = lb ? 'oz' : 'g';
  const smallPerG = lb ? 1 / OZ : 1;
  const pours = usePourRules(p);
  const shown = useCallback(
    () => ({
      container: p.container,
      empty: plain(u.weightValue(p.emptyG), 2),
      capacity: plain(u.weightValue(p.capacityG), 2),
      density: plain(p.density, 3),
      low: String(p.lowPct),
      leak: plain(p.leakGph * smallPerG, lb ? 1 : 0),
      ...pours.shown,
    }),
    [p.container, p.emptyG, p.capacityG, p.density, p.lowPct, p.leakGph, pours.shown, u, smallPerG, lb],
  );
  // Only what's been typed: the scale (or another browser) can change the rest meanwhile, weighing it empty, say.
  const [typed, setTyped] = useState<Partial<ReturnType<typeof shown>>>({});
  const form = { ...shown(), ...typed };
  const [busy, setBusy] = useState(false);
  const [different, setDifferent] = useState(false);
  // In another unit, what was typed means something else.
  useEffect(() => setTyped({}), [u.weight, u.pourLabel]);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setTyped((f) => ({ ...f, [k]: e.target.value }));
  const keg = form.container === 'keg';
  // Something's on tap (or in use), and what's changed says how much of it there is.
  const active = pill.keg ?? pill.cylinder ?? null;
  const before = shown();
  const other = form.container !== before.container;
  // Unless that's what it is (the scale was reset, say, and set up for something else).
  const over = other && form.container !== (pill.keg ? 'keg' : 'co2');
  const measuring = other || (['empty', 'capacity', 'density'] as const).some((k) => form[k] !== before[k]);

  const save = async () => {
    // Only what was changed: the boxes show the settings rounded, in the units picked here.
    const was = shown();
    const patch: ScalePlatformPatch = {};
    let bad = false;
    const take = (k: Exclude<keyof typeof was, 'container'>, put: (v: number) => void) => {
      if (form[k] === was[k]) return;
      const v = typedNumber(form[k]);
      if (Number.isFinite(v)) put(v);
      else bad = true;
    };
    if (form.container !== was.container) patch.container = form.container;
    take('empty', (v) => (patch.emptyG = Math.round(u.weightFromDisplay(v) * 10) / 10));
    take('capacity', (v) => (patch.capacityG = Math.round(u.weightFromDisplay(v) * 10) / 10));
    take('density', (v) => (patch.density = v));
    take('low', (v) => (patch.lowPct = v));
    take('leak', (v) => (patch.leakGph = Math.round((v / smallPerG) * 10) / 10));
    for (const k of USUAL_POURS) take(k, () => Object.assign(patch, pours.patch(k, form[k], patch.density ?? p.density)));
    if (bad) {
      toast({ tone: 'error', title: t('Those need to be numbers') });
      return;
    }
    if (!Object.keys(patch).length) return;
    // Set up for something else altogether: what was on it can't still be.
    if (active && (over || (measuring && different && !other))) patch.endKeg = true;
    setBusy(true);
    try {
      const platform = await scalesApi.patchPlatform(pill.id, patch);
      upsertPill({ ...pill, scale: platform, ...(patch.endKeg ? { keg: null, cylinder: null } : {}) });
      setDifferent(false);
      setTyped({});
      toast({ tone: 'success', title: t('Saved on the scale') });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't save"), body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (canEdit && !busy) void save();
      }}
    >
      <h4>{t("What's on it")}</h4>
      <fieldset className="form-grid" disabled={!canEdit || busy}>
        <label className="field" htmlFor={ids.kind}>
          <span>{t('Container')}</span>
          <select id={ids.kind} className="input" value={form.container} onChange={set('container')}>
            {CONTAINER_KINDS.map((k: ContainerKind) => (
              <option key={k} value={k}>
                {t(CONTAINER_LABELS[k])}
              </option>
            ))}
          </select>
        </label>
        <label className="field" htmlFor={ids.empty}>
          <span>{t('Empty, it weighs ({unit})', { unit: u.weightLabel })}</span>
          <input id={ids.empty} className="input num" inputMode="decimal" value={form.empty} onChange={set('empty')} />
        </label>
        <label className="field" htmlFor={ids.capacity}>
          <span>{t('It holds ({unit})', { unit: u.weightLabel })}</span>
          <input id={ids.capacity} className="input num" inputMode="decimal" value={form.capacity} onChange={set('capacity')} />
        </label>
        {keg && (
          <label className="field" htmlFor={ids.density}>
            <span>{t('Beer density (g/ml)')}</span>
            <input id={ids.density} className="input num" inputMode="decimal" value={form.density} onChange={set('density')} />
          </label>
        )}
        <label className="field" htmlFor={ids.low}>
          <span>{t('Running low under (%)')}</span>
          <input id={ids.low} className="input num" inputMode="decimal" value={form.low} onChange={set('low')} />
        </label>
        {!keg && (
          <label className="field" htmlFor={ids.leak}>
            <span>{t('Leaking over ({unit}/h, 0 for never)', { unit: small })}</span>
            <input id={ids.leak} className="input num" inputMode="decimal" value={form.leak} onChange={set('leak')} />
          </label>
        )}
      </fieldset>
      <p className="hint" style={{ marginTop: 0 }}>
        {keg
          ? t('The keg empty, and the beer in it when full: a 19 L keg holds about 19.2 kg. Or weigh it empty and full, alongside.')
          : t('Stamped on the cylinder: its empty (tare) weight, and how much CO2 it holds. Or weigh it empty and full, alongside.')}
      </p>
      {keg && (
        <PourRules
          form={form}
          usual={pours.usual}
          drinks={p.drinkMaxMl !== null}
          disabled={!canEdit || busy}
          onChange={(x) => setTyped((f) => ({ ...f, ...x }))}
        />
      )}
      {canEdit && active && measuring && !other && <DifferentKeg keg={active} checked={different} onChange={setDifferent} />}
      {canEdit && active && over && (
        <p className="hint" style={{ marginTop: 0 }}>
          {t('Saving this ends {name}: it’s kept with the earlier ones.', { name: kegName(active) })}
        </p>
      )}
      {canEdit && (
        <div className="row">
          <button type="submit" className="btn" disabled={busy}>
            {busy ? <span className="spinner" aria-hidden="true" /> : null} {t('Save')}
          </button>
        </div>
      )}
    </form>
  );
}

/** Zeroing and calibrating the platform, and weighing the container empty or full: done by the scale, followed here. */
function Weigh({ pill, offline, updating }: { pill: Pill; offline: boolean; updating: boolean }) {
  const u = useUnits();
  const { toast } = useLive();
  const massId = useId();
  const [status, setStatus] = useState<PlatformStatus['platform']>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [watching, setWatching] = useState(false);
  const [mass, setMass] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  const [different, setDifferent] = useState(false);
  const active = pill.keg ?? pill.cylinder ?? null;
  const p = status;
  const running = !!p?.op && !pollError;

  // Followed while open: what's on it, and how an operation is going, asked again a moment after each answer. One that
  // finishes changes the platform's settings, and the hub sends its copy of them on. Not while the scale updates itself:
  // it restarts.
  useEffect(() => {
    if (!watching || offline || updating) return;
    let stop = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const s = await scalesApi.status(pill.id);
        if (!stop) {
          setStatus(s.platform);
          setPollError(null);
        }
      } catch (err) {
        if (!stop) setPollError(errorText(err));
      }
      if (!stop) timer = window.setTimeout(() => void tick(), STATUS_EVERY_MS);
    };
    void tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [watching, offline, updating, pill.id]);

  const run = async (op: 'tare' | 'calibrate' | 'empty' | 'full' | 'cancel', grams?: number) => {
    try {
      const endKeg = active !== null && different && (op === 'empty' || op === 'full');
      await scalesApi.op(pill.id, { op, ...(grams !== undefined ? { mass: grams } : {}), ...(endKeg ? { endKeg } : {}) });
      if (endKeg) setDifferent(false);
      setSent(op);
      setWatching(true);
    } catch (err) {
      toast({ tone: 'error', title: t("The scale couldn't do that"), body: errorText(err) });
    }
  };

  if (offline) {
    return (
      <div className="stack">
        <h4>{t('Zero and calibrate')}</h4>
        <p className="muted small">{t("The scale is offline: it's zeroed and calibrated when it's back.")}</p>
      </div>
    );
  }

  const grams = Number(mass.replace(',', '.'));
  return (
    <div className="stack">
      <h4>{t('Zero and calibrate')}</h4>
      {!watching ? (
        <>
          <p className="small muted">
            {t('Zero it with nothing on it, then calibrate it with something you know the weight of. Do it once, when it’s built.')}
          </p>
          <div className="row">
            <button type="button" className="btn" onClick={() => setWatching(true)}>
              <Icon name="scale" size={16} /> {t('Start')}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="scale-live" aria-live="polite" style={pollError ? { opacity: 0.5 } : undefined}>
            <div className="reading-label">{t('On it now')}</div>
            <div className="gravity-value">
              {p?.gross == null ? '–' : fixed(u.weightValue(p.gross), 2)}
              <span className="unit">{u.weightLabel}</span>
            </div>
            <div className="small muted">
              {p ? (p.stable ? t('Steady') : t('Settling…')) : t('Asking the scale…')}
              {p && p.calibrated === false && ` · ${t('Not calibrated')}`}
            </div>
          </div>
          {pollError && (
            <div className="notice danger" role="alert">
              <Icon name="wifiOff" />
              <p>{t("The scale isn't answering: {error}", { error: pollError })}</p>
            </div>
          )}

          {running ? (
            <div className="notice">
              <span className="spinner" aria-hidden="true" />
              <p className="grow">
                {p?.opSettling
                  ? t('The scale is waiting for the reading to settle: keep it still.')
                  : t('The scale is weighing: keep it still.')}
                {p?.opProgress != null && !p.opSettling && <span className="num"> {Math.round(p.opProgress * 100)}%</span>}
              </p>
              <button type="button" className="btn small" onClick={() => void run('cancel')}>
                {t('Cancel')}
              </button>
            </div>
          ) : (
            p?.last &&
            sent && (
              <div className={`notice ${p.last.ok ? 'success' : 'danger'}`} role="status">
                <Icon name={p.last.ok ? 'circleCheck' : 'alert'} />
                <p>{p.last.msg}</p>
              </div>
            )
          )}

          <ol className="device-steps">
            <li>
              {t('Take everything off it.')}{' '}
              <button type="button" className="btn small" disabled={running} onClick={() => void run('tare')}>
                {t('Zero')}
              </button>
            </li>
            <li>
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (grams > 0) void run('calibrate', u.weightFromDisplay(grams));
                }}
              >
                <label htmlFor={massId}>{t('Put on something you know the weight of:')}</label>
                <input
                  id={massId}
                  className="input num"
                  style={{ width: '7rem' }}
                  inputMode="decimal"
                  placeholder={u.weight === 'lb' ? '10' : '5'}
                  value={mass}
                  onChange={(e) => setMass(e.target.value)}
                  aria-describedby={`${massId}-unit`}
                />
                <span id={`${massId}-unit`}>{u.weightLabel}</span>
                <button type="submit" className="btn small" disabled={running || !(grams > 0)}>
                  {t('Calibrate')}
                </button>
              </form>
            </li>
          </ol>
          <p className="small muted">{t('Then, to weigh the container instead of typing it in:')}</p>
          {active && <DifferentKeg keg={active} checked={different} onChange={setDifferent} />}
          <div className="row">
            <button type="button" className="btn small" disabled={running} onClick={() => void run('empty')}>
              {t("It's on, empty")}
            </button>
            <button type="button" className="btn small" disabled={running} onClick={() => void run('full')}>
              {t("It's on, full")}
            </button>
            <button type="button" className="btn small ghost" onClick={() => setWatching(false)}>
              {t('Done')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** What a scale noticed, as a line: an event, or a drink's pours (oldest first) added up. */
function useEventText() {
  const u = useUnits();
  return (events: ScaleEvent[], pill: Pill): { text: string; detail?: string } | string => {
    const e = events[0]!;
    const d = e.data;
    const n = (k: string): number | null => (typeof d[k] === 'number' ? (d[k] as number) : null);
    const g = (k: string) => u.weightText(n(k));
    switch (e.kind) {
      case 'pour': {
        const vol = (list: ScaleEvent[], k: string, gk: string) => {
          const sum = (key: string) => list.reduce((s, x) => s + Number(x.data[key]), 0);
          return Number.isFinite(sum(k)) ? u.pourText(sum(k)) : u.weightText(sum(gk));
        };
        const amount = vol(events, 'ml', 'g');
        if (events.length === 1 && d.top_up === true) return t('Topped up {amount}', { amount });
        const purges = events.filter((x) => typeof x.data.purged_g === 'number');
        const text = purges.length
          ? // i18n: a pour from a keg on a scale, after beer was run off to purge the line first
            t('Poured {amount}, after purging {purged}', { amount, purged: vol(purges, 'purged_ml', 'purged_g') })
          : t('Poured {amount}', { amount });
        if (events.length === 1) return text;
        const list = listText(events.map((x) => vol([x], 'ml', 'g')));
        // i18n: a glass filled by opening the tap more than once, and how much came out each time ("3 goes: 285 ml, 90 ml, 130 ml")
        return { text, detail: tp(events.length, '{count} go: {list}', '{count} goes: {list}', { list }) };
      }
      case 'refill':
        return t('Refilled: {amount} more', { amount: g('added_g') });
      case 'keg_up':
      case 'keg_empty': {
        const name = typeof d.name === 'string' ? d.name : '';
        if (pill.scale?.container === 'co2') {
          if (e.kind === 'keg_empty') return name ? t('Cylinder taken off: {name}', { name }) : t('Cylinder taken off');
          return name ? t('New cylinder: {name}', { name }) : t('New cylinder');
        }
        if (e.kind === 'keg_empty') return name ? t('Keg empty: {name}', { name }) : t('Keg empty');
        return name ? t('Kegged up: {name}', { name }) : t('Kegged up');
      }
      case 'removed':
        return t('Taken off');
      case 'placed':
        return t('Put back on');
      case 'low':
        return t('Running low: {percent}% left', { percent: fixed(n('percent') ?? 0, 0) });
      case 'low_cleared':
        return t('No longer running low');
      case 'empty':
        return t('Empty');
      case 'leak':
        return t('Leaking? Losing {rate}', { rate: rateText(u, n('rate_g_per_h')) });
      case 'leak_cleared':
        return t('No longer leaking');
      case 'fault':
        return typeof d.message === 'string' && d.message ? `${t('Load cell fault')}: ${d.message}` : t('Load cell fault');
      case 'fault_cleared':
        return t('Load cells working again');
    }
  };
}

const EVENT_ICONS: Record<ScaleEvent['kind'], 'beer' | 'up' | 'down' | 'alert' | 'circleCheck'> = {
  pour: 'beer',
  refill: 'up',
  removed: 'up',
  placed: 'down',
  low: 'alert',
  low_cleared: 'circleCheck',
  empty: 'alert',
  leak: 'alert',
  leak_cleared: 'circleCheck',
  fault: 'alert',
  fault_cleared: 'circleCheck',
  keg_up: 'beer',
  keg_empty: 'down',
};

/** How many of what it noticed show at first. A drink can be several events, so more are fetched. */
const SHOWN = 10;
const FETCHED = 40;

function EventList({ pill }: { pill: Pill }) {
  const [events, setEvents] = useState<ScaleEvent[] | null>(null);
  const [all, setAll] = useState(false);
  const text = useEventText();
  const now = useNow(30_000);
  const limit = all ? 200 : FETCHED;
  // Fetched again after a disconnection, or if one came while they were on their way.
  const [again, setAgain] = useState(0);
  const loading = useRef(false);

  useEffect(() => {
    let stop = false;
    loading.current = true;
    void scalesApi
      .events(pill.id, limit)
      .then(
        (e) => !stop && setEvents(e),
        () => !stop && setEvents((had) => had ?? []),
      )
      .finally(() => {
        if (!stop) loading.current = false;
      });
    return () => {
      stop = true;
    };
  }, [pill.id, limit, again]);

  useLiveMessages((msg) => {
    const mine = msg.type === 'scale-event' && msg.event.pillId === pill.id;
    if (msg.type === 'hello' || (mine && loading.current)) setAgain((n) => n + 1);
    if (msg.type === 'scale-event' && msg.event.pillId === pill.id) {
      setEvents((cur) => (cur && !cur.some((e) => e.id === msg.event.id) ? [msg.event, ...cur] : cur));
    }
  });

  const entries = useMemo(() => entriesOf(events ?? []), [events]);

  return (
    <section className="stack" aria-label={t('What it noticed')}>
      <h4>{t('What it noticed')}</h4>
      {events === null ? (
        <div className="skeleton" style={{ height: '4rem' }} />
      ) : events.length === 0 ? (
        <p className="small muted">{t('Nothing yet: pours, refills and warnings show here.')}</p>
      ) : (
        <ul className="scale-events">
          {(all ? entries : entries.slice(0, SHOWN)).map((e) => {
            const said = text(e.events, pill);
            return (
              <li key={e.key}>
                <Icon name={EVENT_ICONS[e.events[0]!.kind]} size={14} />
                <span className="grow">
                  {typeof said === 'string' ? said : said.text}
                  {typeof said !== 'string' && <span className="small muted scale-goes">{said.detail}</span>}
                </span>
                <time className="small muted" dateTime={new Date(e.at).toISOString()} title={dateTime(e.at)}>
                  {timeAgo(e.at, now)}
                </time>
              </li>
            );
          })}
        </ul>
      )}
      {events && !all && (entries.length > SHOWN || events.length >= FETCHED) && (
        <div className="row">
          <button type="button" className="btn small ghost" onClick={() => setAll(true)}>
            {t('Show more')}
          </button>
        </div>
      )}
    </section>
  );
}

/** The RogueBrew Scale boards (an ESP32-C3) haven't the memory for Bluetooth and https at once. The SuperMini has. */
const relayCosts = (model: string): boolean => model.startsWith('rbscale');

/**
 * The scale this platform is on: how it's doing, its other platforms, relaying, its firmware (it updates itself, from
 * its firmware's releases: the hub has it look, and install what it found), and removing it.
 */
function BoardSection({ board, pill, isOwner }: { board: ScaleBoard; pill: Pill; isOwner: boolean }) {
  const { toast, upsertScale } = useLive();
  const now = useNow(15_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const signal = signalQuality(board.rssi);
  const offline = board.state === 'offline';

  const act = async (what: string, fn: () => Promise<unknown>, done?: string | ((scale: ScaleBoard | null) => string)) => {
    setBusy(what);
    try {
      const r = await fn();
      const scale = r && typeof r === 'object' && 'platforms' in r ? (r as ScaleBoard) : null;
      if (scale) upsertScale(scale);
      if (done) toast({ tone: 'success', title: typeof done === 'string' ? done : done(scale) });
    } catch (err) {
      toast({ tone: 'error', title: t("The scale couldn't do that"), body: errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="stack" aria-label={t('The scale')}>
      <div className="row">
        <h4 className="grow">
          {board.name}{' '}
          <span className={`chip${board.state === 'online' ? ' brew' : board.state === 'offline' ? ' warning' : ''}`}>
            {board.state === 'online' ? t('Online') : board.state === 'late' ? t('Late') : board.state === 'offline' ? t('Offline') : '…'}
          </span>
        </h4>
        {board.ip && (
          <a className="btn small ghost" href={`http://${board.ip}/`} target="_blank" rel="noreferrer">
            <Icon name="external" size={14} /> {t('Its own page')}
          </a>
        )}
      </div>
      <dl className="kv">
        <div>
          <dt>{t('Address')}</dt>
          <dd className="num">
            {board.ip ?? '–'} · {board.hostname}.local
          </dd>
        </div>
        <div>
          <dt>{t('Firmware')}</dt>
          <dd className="num">
            {board.firmware ?? '–'}{' '}
            {board.updating ? (
              <span className="chip">{t('Updating…')}</span>
            ) : (
              board.update && <span className="chip brew">{t('{version} available', { version: board.update })}</span>
            )}
          </dd>
        </div>
        <div>
          <dt>{t('Signal')}</dt>
          <dd>
            <span className={`signal-quality ${signal?.quality ?? ''}`}>{signal ? `${signal.label} · ${signal.rssi} dBm` : '–'}</span>{' '}
            <SignalBars rssi={board.rssi} />
          </dd>
        </div>
        <div>
          <dt>{t('Last heard')}</dt>
          <dd>{timeAgo(board.lastSeenAt, now)}</dd>
        </div>
        {board.relay && (
          <div>
            <dt>{t('Bluetooth relay')}</dt>
            <dd>
              {board.relay.enabled
                ? t('Passed on {sent} of {heard} heard', { sent: board.relay.sent, heard: board.relay.heard })
                : t('Off')}
              {board.relay.lastError && <span className="small muted"> · {board.relay.lastError}</span>}
            </dd>
          </div>
        )}
      </dl>
      {board.clockValid === false && (
        <div className="notice warning">
          <Icon name="clock" />
          <p>{t("The scale's clock isn't set yet, so it isn't logging. The hub sets it when the scale next reports.")}</p>
        </div>
      )}
      {board.error && !offline && (
        <div className="notice danger">
          <Icon name="alert" />
          <p>{board.error}</p>
        </div>
      )}

      <h5>{t('Platforms')}</h5>
      <ul className="scale-platforms">
        {board.platforms.map((p) => (
          <li key={p.index}>
            {isOwner && (
              <Switch
                on={p.enabled}
                disabled={offline || busy !== null || (p.enabled && p.pillId === pill.id)}
                label={p.enabled ? t('Turn {name} off', { name: p.name }) : t('Turn {name} on', { name: p.name })}
                onChange={(on) =>
                  void act(`p${p.index}`, () => scalesApi.patch(board.id, { platforms: [{ index: p.index, enabled: on }] }))
                }
              />
            )}
            <span className="grow">
              {p.pillId && p.pillId !== pill.id ? <a href={href.pill(p.pillId)}>{p.name}</a> : <strong>{p.name}</strong>}
              <span className="small muted">
                {' '}
                · {t('Platform {n}', { n: p.index + 1 })} · DT {p.dt} / SCK {p.sck}
                {p.enabled ? ` · ${t(CONTAINER_LABELS[p.container])}` : ` · ${t('Off')}`}
              </span>
            </span>
          </li>
        ))}
      </ul>

      {isOwner && (
        <div className="scale-relay">
          <label className="row" style={{ gap: '0.5rem' }}>
            <Switch
              on={board.relay?.enabled ?? false}
              disabled={offline || busy !== null}
              label={t('Pass on what it hears over Bluetooth')}
              onChange={(on) => void act('relay', () => scalesApi.patch(board.id, { relay: on }))}
            />
            <span>{t('Pass on what it hears over Bluetooth (a relay)')}</span>
          </label>
          <p className="hint">
            {t('Switch it on if a RAPT device or Tilt is out of the hub’s reach but near this scale.')}
            {relayCosts(board.model) && (
              <>
                {' '}
                {t(
                  'While it’s on, the scale is short of memory and can’t check for updates or send webhooks of its own to https addresses, like Discord. The hub’s webhooks work as usual.',
                )}
              </>
            )}
          </p>
        </div>
      )}
      {isOwner && board.selfUpdates === false && (
        <p className="hint">{t("This scale's firmware can't update itself: set it up again over USB to put newer firmware on it.")}</p>
      )}
      {isOwner && board.selfUpdates !== false && (
        <div className="row">
          <label className="row" style={{ gap: '0.5rem' }}>
            <Switch
              on={board.betas}
              disabled={offline || busy !== null || board.updating}
              label={t('Include betas')}
              onChange={(on) => void act('betas', () => scalesApi.patch(board.id, { betas: on }))}
            />
            <span>{t('Include betas')}</span>
          </label>
        </div>
      )}
      {isOwner && (
        <div className="row">
          {board.update && board.selfUpdates !== false && (
            <button
              type="button"
              className="btn primary"
              disabled={offline || busy !== null || board.updating}
              onClick={() =>
                void act(
                  'update',
                  () => scalesApi.update(board.id),
                  (s) => t('Updated to {version}', { version: s?.firmware ?? '' }),
                )
              }
            >
              {board.updating || busy === 'update' ? <span className="spinner" aria-hidden="true" /> : <Icon name="download" size={16} />}{' '}
              {t('Update to {version}', { version: board.update })}
            </button>
          )}
          {board.selfUpdates !== false && (
            <button
              type="button"
              className="btn"
              disabled={offline || busy !== null || board.updating}
              onClick={() =>
                void act(
                  'check',
                  () => scalesApi.check(board.id),
                  (s) => (s?.update ? t('{version} available', { version: s.update }) : t('Up to date')),
                )
              }
            >
              {busy === 'check' ? <span className="spinner" aria-hidden="true" /> : <Icon name="refresh" size={16} />}{' '}
              {t('Check for updates')}
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={offline || busy !== null}
            onClick={() => void act('identify', () => scalesApi.identify(board.id), t('Its light is blinking'))}
          >
            <Icon name="eye" size={16} /> {t('Find it')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={offline || busy !== null}
            onClick={() => void act('reboot', () => scalesApi.reboot(board.id), t('Restarting'))}
          >
            <Icon name="refresh" size={16} /> {t('Restart')}
          </button>
          <button type="button" className="btn danger" disabled={busy !== null} onClick={() => setConfirm(true)}>
            <Icon name="trash" size={16} /> {t('Remove scale')}
          </button>
        </div>
      )}
      {confirm && (
        <Confirm
          title={t('Remove {name}?', { name: board.name })}
          body={
            <p>
              {t(
                "This removes every platform on it from the hub, with all of their readings, and the scale forgets this hub. This can't be undone. (To keep the readings, archive the platforms instead.)",
              )}
            </p>
          }
          confirm={t('Remove scale')}
          danger
          onClose={() => setConfirm(false)}
          onConfirm={async () => {
            try {
              await scalesApi.remove(board.id);
              toast({ tone: 'success', title: t('{name} removed', { name: board.name }) });
              window.location.hash = '#/';
            } catch (err) {
              toast({ tone: 'error', title: t("Couldn't remove it"), body: errorText(err) });
            }
          }}
        />
      )}
    </section>
  );
}
