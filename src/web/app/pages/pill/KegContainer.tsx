import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import {
  kegTypeInputSchema,
  NOTHING_G,
  typeCapacityG,
  weighKeg,
  type Keg,
  type KegContainer,
  type KegContainerInput,
  type KegKind,
  type KegProblem,
  type KegType,
  type Pill,
} from '@rapthooker/shared';
import { errorText } from '../../api';
import { useLive } from '../../live';
import { useUnits } from '../../units';
import { fixed, num, timeAgo, useNow } from '../../format';
import { Icon } from '../../components/Icon';
import { FieldError, useFormCheck } from '../../validation';
import { t, tk } from '../../i18n';
import { KegBar } from '../devices/keg';
import { kegSizeText, kegTypeText, useKegTypes } from '../devices/kegTypes';
import { plain, platformOf, typedNumber } from '../devices/scale';
import { scalesApi } from '../devices/scalesApi';

/** How often the scale is asked what's on the platform while the dialog is open (after each answer). */
const EVERY_MS = 1_000;
/** After it didn't answer. */
const RETRY_MS = 4_000;

/** What's on a scale's platform this moment, or what it last said if it isn't answering. */
export interface NowOnScale {
  gross: number | null;
  stable: boolean | null;
  calibrated: boolean;
  /** When it said so, if that isn't now. */
  since: number | null;
  /** The scale has answered, or it's known not to. */
  asked: boolean;
  /** It isn't answering. */
  offline: boolean;
}

export function useNowOnScale(pill: Pill, watch: boolean): NowOnScale {
  const [now, setNow] = useState<{ gross: number | null; stable: boolean; calibrated: boolean } | 'offline' | null>(null);
  useEffect(() => {
    if (!watch) return;
    let stop = false;
    let timer: number | undefined;
    const ask = async () => {
      let ok = false;
      try {
        const { platform: p } = await scalesApi.status(pill.id);
        ok = p !== null;
        if (!stop) setNow(p ? { gross: p.gross ?? null, stable: p.stable === true, calibrated: p.calibrated !== false } : 'offline');
      } catch {
        if (!stop) setNow('offline');
      }
      if (!stop) timer = window.setTimeout(() => void ask(), ok ? EVERY_MS : RETRY_MS);
    };
    void ask();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [watch, pill.id]);
  if (now && now !== 'offline') return { ...now, since: null, asked: true, offline: false };
  return {
    gross: now === 'offline' ? (pill.live.latest?.weight ?? null) : null,
    stable: null,
    calibrated: pill.scale?.calibrated !== false,
    since: pill.live.lastReadingAt,
    asked: now === 'offline',
    offline: now === 'offline',
  };
}

/** What's picked in the dialog: the keg as it is, a type from the list, or a new type being added. */
type Choice = 'as-is' | 'new' | `type:${string}`;

export interface ContainerForm {
  kind: KegKind;
  /** An earlier keg is being changed: nothing on the scale has to do with it. */
  past: boolean;
  /** Set up as it is on the scale (or as an earlier keg was). */
  asIs: KegContainer;
  /** That's not set up as anything yet. */
  unset: boolean;
  types: KegType[] | null;
  choice: Choice;
  pick: (choice: Choice) => void;
  empty: string;
  setEmpty: (text: string) => void;
  name: string;
  setName: (text: string) => void;
  holds: string;
  setHolds: (text: string) => void;
  /** Saves the new type and picks it. False if something's wrong with it. */
  saveType: () => Promise<boolean>;
  typeErrors: Partial<Record<string, string>>;
  /** The keg as it would be kegged up; its empty weight is NaN until it's given. */
  container: KegContainer;
  /** What to send: undefined for a device without one, or an earlier keg left as it was. */
  input: () => KegContainerInput | undefined;
  changed: boolean;
}

/** The keg (or cylinder) in the dialog for kegging up on a scale, or changing a keg that was. */
export function useContainerForm(pill: Pill, keg: Keg | null, kind: KegKind, on: boolean): ContainerForm {
  const u = useUnits();
  const { toast } = useLive();
  const p = platformOf(pill);
  const past = keg !== null && keg.endedAt !== null;
  const { types, add } = useKegTypes(on);
  const [asIs] = useState<KegContainer>(() => {
    const had = (keg ?? pill.keg ?? pill.cylinder)?.container;
    return past && had ? had : { kind, name: had?.name ?? '', emptyG: p.emptyG, capacityG: p.capacityG, density: p.density };
  });
  // A platform nobody has set up yet: what the keg weighs empty has to be given.
  const unset = asIs.emptyG === 0 && asIs.capacityG === 0;
  const asIsEmpty = unset ? null : asIs.emptyG;
  const shown = (g: number | null) => (g === null ? '' : plain(u.weightValue(g), 2));
  const [choice, setChoice] = useState<Choice>('as-is');
  // The weight picked, kept as it is until the box is changed: the box shows it rounded.
  const [picked, setPicked] = useState<number | null>(asIsEmpty);
  const [empty, setEmpty] = useState(() => shown(asIsEmpty));
  const [name, setName] = useState('');
  const [holds, setHolds] = useState('');

  const type = choice.startsWith('type:') ? types?.find((x) => `type:${x.id}` === choice) : undefined;
  const typedEmpty = empty === shown(picked) ? picked : u.weightFromDisplay(typedNumber(empty));
  const emptyG = typedEmpty === null || !Number.isFinite(typedEmpty) ? NaN : Math.round(typedEmpty * 10) / 10;
  const size = typedNumber(holds);
  const newType = {
    kind,
    name: name.trim(),
    capacityL: kind === 'keg' ? size : null,
    capacityG: kind === 'co2' ? u.weightFromDisplay(size) : null,
    emptyG: Number.isNaN(emptyG) ? null : emptyG,
  };
  const check = useFormCheck(kegTypeInputSchema, newType, { name: tk('Name'), capacityL: tk('Holds'), capacityG: tk('Holds') });
  const capacityG =
    choice === 'as-is' ? asIs.capacityG : (typeCapacityG(choice === 'new' ? newType : (type ?? newType), asIs.density) ?? 0) || 0;
  const container: KegContainer = {
    kind,
    name: choice === 'as-is' ? asIs.name : choice === 'new' ? newType.name : (type?.name ?? ''),
    emptyG,
    capacityG,
    density: asIs.density,
  };
  const changed = choice !== 'as-is' || empty !== shown(asIsEmpty);

  return {
    kind,
    past,
    asIs,
    unset,
    types: types?.filter((x) => x.kind === kind) ?? null,
    choice,
    pick: (next) => {
      setChoice(next);
      const g = next === 'as-is' ? asIsEmpty : next === 'new' ? null : (types?.find((x) => `type:${x.id}` === next)?.emptyG ?? null);
      setPicked(g);
      setEmpty(shown(g));
    },
    empty,
    setEmpty,
    name,
    setName,
    holds,
    setHolds,
    saveType: async () => {
      if (!check.ok(t("Couldn't save the type"))) return false;
      try {
        const saved = await add(newType);
        setChoice(`type:${saved.id}`);
        setPicked(saved.emptyG);
        setEmpty(shown(saved.emptyG));
        toast({ tone: 'success', title: t('{name} added to your types', { name: saved.name }) });
        return true;
      } catch (err) {
        toast({ tone: 'error', title: t("Couldn't save the type"), body: errorText(err) });
        return false;
      }
    },
    typeErrors: check.errors,
    container,
    // One that's on tap follows the scale, so there's only something to say when it's changed.
    input: () => (on && (changed || keg === null) ? { kind, name: container.name, emptyG, capacityG } : undefined),
    changed,
  };
}

const PROBLEMS: Record<KegKind, Record<KegProblem, string>> = {
  keg: {
    nothing: tk("There's nothing on the scale."),
    light: tk("That's lighter than the empty keg. Is it the right type?"),
    over: tk("That's more than the keg holds. Is it the right type?"),
  },
  co2: {
    nothing: tk("There's nothing on the scale."),
    light: tk("That's lighter than the empty cylinder. Is that its empty weight?"),
    over: tk("That's more than the cylinder holds. Is that its empty weight?"),
  },
};

/** Which keg (or cylinder) it is, what it weighs empty, and what that makes of what's on the scale right now. */
export function ContainerFields({ pill, form, now, error }: { pill: Pill; form: ContainerForm; now: NowOnScale; error?: string }) {
  const u = useUnits();
  const ids = { type: useId(), empty: useId(), name: useId(), holds: useId() };
  const [saving, setSaving] = useState(false);
  const picker = useRef<HTMLSelectElement>(null);
  const cylinder = form.kind === 'co2';
  const { types, choice, asIs } = form;
  const mine = types?.filter((x) => !x.builtIn) ?? [];
  const common = types?.filter((x) => x.builtIn) ?? [];
  const type = types?.find((x) => `type:${x.id}` === choice);
  const option = (x: KegType) => (
    <option key={x.id} value={`type:${x.id}`}>
      {[x.name, kegTypeText(u, x)].filter(Boolean).join(' · ')}
    </option>
  );
  const asIsSize = kegSizeText(u, form.kind, cylinder ? asIs.capacityG : asIs.capacityG / asIs.density / 1000, asIs.emptyG, asIs.name);
  const asIsLabel = form.past ? t('As it was') : form.unset ? t('Pick a type') : t('As it’s set up now');

  return (
    <div className="stack keg-container">
      <div className="field">
        <label className="label" htmlFor={ids.type}>
          {cylinder ? t('Cylinder') : t('Keg type')}
        </label>
        <select ref={picker} id={ids.type} className="select" value={choice} onChange={(e) => form.pick(e.target.value as Choice)}>
          <option value="as-is">{form.unset ? asIsLabel : [asIsLabel, asIs.name, asIsSize].filter(Boolean).join(' · ')}</option>
          {mine.length > 0 && <optgroup label={t('Yours')}>{mine.map(option)}</optgroup>}
          {common.length > 0 && (
            <optgroup label={cylinder ? t('Common sizes') : t('Common ones, approximate')}>{common.map(option)}</optgroup>
          )}
          <option value="new">{cylinder ? t('Add a cylinder type…') : t('Add a keg type…')}</option>
        </select>
      </div>
      {choice === 'new' && (
        <div className="form-grid">
          <label className="field" htmlFor={ids.name}>
            <span>{t('What to call it')}</span>
            <input
              id={ids.name}
              className="input"
              maxLength={40}
              value={form.name}
              onChange={(e) => form.setName(e.target.value)}
              placeholder={cylinder ? 'CO2 6 kg' : '19 L corny'}
            />
            <FieldError error={form.typeErrors.name} />
          </label>
          <label className="field" htmlFor={ids.holds}>
            <span>{cylinder ? t('It holds ({unit})', { unit: u.weightLabel }) : t('Holds (litres)')}</span>
            <input
              id={ids.holds}
              className="input num"
              inputMode="decimal"
              value={form.holds}
              onChange={(e) => form.setHolds(e.target.value)}
              placeholder={cylinder ? '6' : '19'}
            />
            <FieldError error={form.typeErrors.capacityL ?? form.typeErrors.capacityG} />
          </label>
        </div>
      )}
      <div className="field">
        <label className="label" htmlFor={ids.empty}>
          {t('Empty, it weighs ({unit})', { unit: u.weightLabel })}
        </label>
        <div className="row keg-empty">
          <input
            id={ids.empty}
            className="input num"
            inputMode="decimal"
            value={form.empty}
            onChange={(e) => form.setEmpty(e.target.value)}
          />
          {!form.past && (
            <button
              type="button"
              className="btn"
              disabled={now.gross === null || now.gross < NOTHING_G || now.since !== null || now.stable === false}
              onClick={() => form.setEmpty(plain(u.weightValue(now.gross!), 2))}
            >
              <Icon name="scale" size={16} /> {t('It’s on there empty')}
            </button>
          )}
        </div>
        <FieldError error={error} />
        <span className="hint">
          {cylinder
            ? t('It’s stamped on the cylinder, often after TW or TARE.')
            : type?.builtIn && type.emptyG !== null
              ? t('Kegs vary by a few hundred grams. Weigh yours empty if you can.')
              : t('With its lid and posts on. Weigh it empty if you can.')}
        </span>
      </div>
      {choice === 'new' && (
        <div className="row">
          <button
            type="button"
            className="btn small"
            disabled={saving}
            onClick={() => {
              setSaving(true);
              void form
                .saveType()
                // This button goes once it's saved.
                .then((saved) => saved && picker.current?.focus())
                .finally(() => setSaving(false));
            }}
          >
            <Icon name="check" size={14} /> {t('Save type')}
          </button>
        </div>
      )}
      {!form.past && <LiveWeight pill={pill} form={form} now={now} />}
    </div>
  );
}

/** What's on the scale right now, and what's in the keg going by that: the figure, the sum behind it and what's odd about it. */
function LiveWeight({ pill, form, now }: { pill: Pill; form: ContainerForm; now: NowOnScale }) {
  const u = useUnits();
  const at = useNow(15_000);
  const { container: c, kind } = form;
  const known = !Number.isNaN(c.emptyG);
  const v = now.gross !== null && known ? weighKeg(now.gross, c) : null;
  const contents = v ? Math.max(0, v.contents) : null;
  const volume = v?.volume == null ? null : Math.max(0, v.volume);
  const full = v === null || v.fill === null ? null : t('{percent}% full', { percent: num(Math.max(0, v.fill), 0) });
  const amount = v === null ? '–' : kind === 'keg' ? u.volumeText(volume, pill.servingUnit) : u.weightText(contents);
  // Read out once it settles, or another keg is picked: not every reading.
  const [said, setSaid] = useState('');
  const steady = now.stable === true && v !== null;
  useEffect(() => {
    if (steady) setSaid([amount, full].filter(Boolean).join(', '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [steady, c.emptyG, c.capacityG]);
  const warning = !now.calibrated
    ? t("The scale isn't calibrated yet, so this can't be right. Calibrate it first, under Zero and calibrate.")
    : v?.problem
      ? t(PROBLEMS[kind][v.problem])
      : null;
  return (
    <div className="keg-live" role="group" aria-label={t('On the scale now')} style={{ '--pill': pill.color } as CSSProperties}>
      <div className="keg-live-top">
        <div className="gravity-value">
          {amount}
          {full && <span className="unit">{full}</span>}
        </div>
        <span className={`chip${now.stable ? ' brew' : ''}`}>
          {!now.asked ? t('Asking the scale…') : now.stable === null ? t('Not live') : now.stable ? t('Steady') : t('Settling…')}
        </span>
      </div>
      <p className="sr-only" aria-live="polite">
        {steady && said}
      </p>
      {v !== null && c.capacityG > 0 && <KegBar fill={v.fill} color={pill.color} low={0} label={t('How full it is')} />}
      {now.gross !== null && (
        <p className="small muted num">
          {v === null
            ? t('{gross} on the scale. Say what it weighs empty to see how much is in it.', { gross: u.weightText(now.gross) })
            : kind === 'keg'
              ? t('{gross} on the scale − {empty} empty = {contents} of beer. At {density} kg a litre, that’s {volume}.', {
                  gross: u.weightText(now.gross),
                  empty: u.weightText(c.emptyG),
                  contents: u.weightText(v.contents),
                  density: fixed(c.density, 2),
                  volume: u.volumeText(v.volume, pill.servingUnit),
                })
              : t('{gross} on the scale − {empty} empty = {contents} of CO2', {
                  gross: u.weightText(now.gross),
                  empty: u.weightText(c.emptyG),
                  contents: u.weightText(v.contents),
                })}
        </p>
      )}
      <div role="status">
        {now.offline && (
          <div className="notice warning">
            <Icon name="wifiOff" />
            <p>
              {now.gross === null || now.since === null
                ? t("The scale isn't answering.")
                : t("The scale isn't answering, so this is from {time}.", { time: timeAgo(now.since, at) })}{' '}
              {pill.keepsKegs
                ? t('You can still save this: the scale gets it once it answers.')
                : form.changed && t('It has to be on to change what’s on it.')}
            </p>
          </div>
        )}
        {warning && (
          <div className="notice warning">
            <Icon name="alert" />
            <p>{warning}</p>
          </div>
        )}
      </div>
    </div>
  );
}
