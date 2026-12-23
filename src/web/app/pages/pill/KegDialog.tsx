import { useEffect, useId, useMemo, useState } from 'react';
import { kegStartSchema, type Brew, type Keg, type KegKind, type Pill } from '@rapthooker/shared';
import { api, errorText } from '../../api';
import { useLive } from '../../live';
import { dateOnly, fixed, fromLocalInput, toLocalInput } from '../../format';
import { Icon } from '../../components/Icon';
import { Modal } from '../../components/ui';
import { FieldError, useFormCheck } from '../../validation';
import { t, tk } from '../../i18n';
import { kegKind, kegName } from '../devices/keg';
import { ContainerFields, useContainerForm, useNowOnScale } from './KegContainer';

const LABELS = {
  name: tk('Name'),
  style: tk('Style'),
  abv: tk('ABV (%)'),
  brewId: tk('Fill in from a brew'),
  keggedAt: tk('Kegged up at'),
  'container.emptyG': tk('Empty weight'),
};

/** A brew as a choice to fill a keg in from. */
const brewChoice = (b: Brew): string =>
  [b.name, b.style, b.stats.abv === null ? null : t('{abv}% ABV', { abv: fixed(b.stats.abv, 1) }), dateOnly(b.startedAt)]
    .filter(Boolean)
    .join(' · ');

/**
 * Kegging up a beer or putting a new cylinder on (keg null), or changing one. On a scale it says which keg it is, and
 * shows live what that makes of what's on the scale. The rest is optional; picking a brew only fills the boxes in.
 */
export function KegModal({ pill, keg, onClose }: { pill: Pill; keg: Keg | null; onClose: () => void }) {
  const { toast } = useLive();
  const onScale = pill.kind === 'scale';
  const kind: KegKind = keg ? kegKind(keg) : pill.scale?.container === 'co2' ? 'co2' : 'keg';
  const cylinder = kind === 'co2';
  const past = keg !== null && keg.endedAt !== null;
  const [name, setName] = useState(keg?.name ?? '');
  const [style, setStyle] = useState(keg?.style ?? '');
  const [abv, setAbv] = useState(keg?.abv == null ? '' : String(keg.abv));
  const [brewId, setBrewId] = useState<string | null>(keg?.brewId ?? null);
  const [earlier, setEarlier] = useState(keg !== null);
  const [keggedAt, setKeggedAt] = useState(toLocalInput(keg?.keggedAt ?? Date.now() - 3_600_000));
  const [asNow, setAsNow] = useState(false);
  const [brews, setBrews] = useState<Brew[] | null>(null);
  const [busy, setBusy] = useState(false);
  const brewField = useId();
  const form = useContainerForm(pill, keg, kind, onScale);
  const now = useNowOnScale(pill, onScale && !past);
  const replacing = keg === null ? (cylinder ? pill.cylinder : pill.keg) : null;

  useEffect(() => {
    if (cylinder) return;
    let live = true;
    api
      .brews()
      .then((list) => live && setBrews(list))
      .catch(() => live && setBrews([]));
    return () => {
      live = false;
    };
  }, [cylinder]);
  const choices = useMemo(() => [...(brews ?? [])].sort((a, b) => b.startedAt - a.startedAt), [brews]);

  const abvValue = abv.trim() === '' ? null : Number(abv.replace(',', '.'));
  // An unchanged time is left alone: the hub works out again how much went in when it changes.
  const movedAt = earlier && (keg === null || keggedAt !== toLocalInput(keg.keggedAt));
  const container = form.input();
  const body = {
    pillId: pill.id,
    name: name.trim(),
    ...(cylinder ? {} : { style: style.trim(), abv: abvValue, brewId }),
    keggedAt: movedAt ? fromLocalInput(keggedAt) : undefined,
    ...(container ? { container } : {}),
  };
  const check = useFormCheck(kegStartSchema, body, LABELS);
  const { errors } = check;
  const failed = keg ? t("Couldn't save it") : cylinder ? t("Couldn't put it on") : t("Couldn't keg it up");

  const pick = (id: string) => {
    if (!id) return setBrewId(null);
    const b = choices.find((c) => c.id === id);
    if (!b) return;
    setBrewId(b.id);
    setName(b.name);
    setStyle(b.style ?? '');
    setAbv(b.stats.abv === null ? '' : String(Math.round(b.stats.abv * 10) / 10));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!check.ok(failed)) return;
    setBusy(true);
    try {
      // A new type is saved with it.
      if (onScale && form.choice === 'new' && !(await form.saveType())) return;
      const { pillId, ...input } = body;
      if (keg) {
        await api.updateKeg(keg.id, { ...input, ...(asNow && pill.vessel ? { vessel: pill.vessel } : {}) });
        toast({ tone: 'success', title: t('Saved') });
      } else {
        const saved = await api.startKeg(pillId, input);
        if (cylinder) toast({ tone: 'success', title: t('New cylinder put on') });
        else toast({ tone: 'success', title: t('{name} kegged up', { name: kegName(saved) }), body: t('Cheers! 🍻') });
      }
      onClose();
    } catch (err) {
      toast({ tone: 'error', title: failed, body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={keg ? t('Edit {name}', { name: kegName(keg) }) : cylinder ? t('New cylinder') : t('Keg up')}
      onClose={onClose}
      className={onScale ? 'keg-modal' : undefined}
    >
      {!keg && !onScale && (
        <p className="muted small">
          {t('Under {device}. Everything here is optional: how much is left comes from what {device} measures.', { device: pill.name })}
        </p>
      )}
      {replacing && (
        <div className="notice warning">
          <Icon name="alert" />
          <p>
            {cylinder
              ? t('This takes the place of {name}, which goes with the earlier cylinders.', { name: kegName(replacing) })
              : t('{name} is still on tap: kegging up another beer marks it empty.', { name: kegName(replacing) })}
          </p>
        </div>
      )}
      <form className="stack" onSubmit={submit}>
        {onScale && <ContainerFields pill={pill} form={form} now={now} error={errors['container.emptyG']} />}
        {onScale && !cylinder && (
          <h3 className="subhead" style={{ margin: 0 }}>
            {t('The beer')}
          </h3>
        )}
        {choices.length > 0 && (
          <div className="field">
            <label className="label" htmlFor={brewField}>
              {t('Fill in from a brew')}
            </label>
            <select id={brewField} className="select" value={brewId ?? ''} onChange={(e) => pick(e.target.value)}>
              <option value="">{t('None')}</option>
              {choices.map((b) => (
                <option key={b.id} value={b.id}>
                  {brewChoice(b)}
                </option>
              ))}
            </select>
            <span className="hint">{t('Only fills in the boxes below: change anything you like.')}</span>
          </div>
        )}
        <label className="field">
          <span>{cylinder ? t('Name (optional)') : t('Name')}</span>
          <input
            className="input"
            maxLength={60}
            autoFocus={!onScale}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={cylinder ? undefined : 'Pale ale'}
          />
          <FieldError error={errors.name} />
        </label>
        {!cylinder && (
          <div className="form-grid">
            <label className="field">
              <span>{t('Style')}</span>
              <input
                className="input"
                maxLength={60}
                value={style}
                onChange={(e) => setStyle(e.target.value)}
                placeholder="American Pale Ale"
              />
              <FieldError error={errors.style} />
            </label>
            <label className="field">
              <span>{t('ABV (%)')}</span>
              <input
                className="input num"
                type="number"
                inputMode="decimal"
                min={0}
                max={30}
                step={0.01}
                value={abv}
                onChange={(e) => setAbv(e.target.value)}
                placeholder="5.2"
              />
              <FieldError error={errors.abv && tk('Between 0 and 30')} />
            </label>
          </div>
        )}
        {!keg && (
          <label className="check">
            <input type="checkbox" checked={earlier} onChange={(e) => setEarlier(e.target.checked)} />
            <span>
              {cylinder ? t('It was put on earlier') : t('It was kegged earlier')}
              <small>{t('Count the readings since then.')}</small>
            </span>
          </label>
        )}
        {earlier && (
          <label className="field">
            <span>{cylinder ? t('Put on at') : t('Kegged up at')}</span>
            <input
              className="input"
              type="datetime-local"
              value={keggedAt}
              max={toLocalInput(keg?.endedAt ?? Date.now())}
              onChange={(e) => setKeggedAt(e.target.value)}
            />
            <FieldError error={errors.keggedAt && tk('Pick a date and time')} />
          </label>
        )}
        {past && !onScale && (
          <label className="check">
            <input type="checkbox" checked={asNow} onChange={(e) => setAsNow(e.target.checked)} />
            <span>
              {t('Use the keg as it’s set up now')}
              <small>{t('This keg keeps the size it had. Tick this if that was wrong.')}</small>
            </span>
          </label>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {keg ? (
              <>
                <Icon name="check" size={16} /> {t('Save')}
              </>
            ) : cylinder ? (
              <>
                <Icon name="check" size={16} /> {t('Put it on')}
              </>
            ) : (
              <>
                <Icon name="beer" size={16} /> {t('Keg up')}
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}
