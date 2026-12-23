import { useState } from 'react';
import { createPortal } from 'react-dom';
import { KEG_KINDS, kegTypeInputSchema, type KegKind, type KegType } from '@rapthooker/shared';
import { api, errorText } from '../../api';
import { useLive } from '../../live';
import { useUnits } from '../../units';
import { t, tk } from '../../i18n';
import { Icon } from '../../components/Icon';
import { Confirm, Modal } from '../../components/ui';
import { FieldError, useFormCheck } from '../../validation';
import { kegTypeText, useKegTypes } from '../devices/kegTypes';
import { plain, typedNumber } from '../devices/scale';

const KIND_LABELS: Record<KegKind, string> = { keg: tk('Keg'), co2: tk('CO2 cylinder') };

/** The kegs and cylinders you have, to pick from when kegging up on a scale. Only shown once there's a scale. */
export function KegTypesSection() {
  const { pills, isOwner, toast } = useLive();
  const u = useUnits();
  const scales = pills.some((p) => p.kind === 'scale');
  const { types, reload } = useKegTypes(scales);
  const [editing, setEditing] = useState<KegType | 'new' | null>(null);
  const [deleting, setDeleting] = useState<KegType | null>(null);
  if (!scales) return null;
  const mine = types?.filter((x) => !x.builtIn) ?? [];
  const common = types?.filter((x) => x.builtIn) ?? [];
  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>
            <Icon name="beer" /> {t('Kegs and cylinders')}
          </h2>
          <p>{t('The ones you have, to pick from when you keg up on a scale. Changing one here doesn’t change kegs already kegged up.')}</p>
        </div>
        {isOwner && (
          <button type="button" className="btn" onClick={() => setEditing('new')}>
            <Icon name="plus" size={16} /> {t('Add one')}
          </button>
        )}
      </div>
      {types && mine.length === 0 && <p className="muted small">{t('None of your own yet.')}</p>}
      {mine.length > 0 && (
        <ul className="list" aria-label={t('Yours')}>
          {mine.map((x) => (
            <li key={x.id} className="list-item">
              <div className="grow">
                <h4>{x.name}</h4>
                <p>{[t(KIND_LABELS[x.kind]), kegTypeText(u, x)].filter(Boolean).join(' · ')}</p>
              </div>
              {isOwner && (
                <>
                  <button
                    type="button"
                    className="btn small icon ghost"
                    aria-label={t('Edit {name}', { name: x.name })}
                    title={t('Edit')}
                    onClick={() => setEditing(x)}
                  >
                    <Icon name="pencil" size={16} />
                  </button>
                  <button
                    type="button"
                    className="btn small icon ghost"
                    aria-label={t('Delete {name}', { name: x.name })}
                    title={t('Delete')}
                    onClick={() => setDeleting(x)}
                  >
                    <Icon name="trash" size={16} />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {common.length > 0 && (
        <details className="keg-common">
          <summary>{t('Common ones that come with BrewHooker')}</summary>
          <p className="hint">{t('Their weights are approximate. Add your own to be exact.')}</p>
          <ul>
            {common.map((x) => (
              <li key={x.id}>
                {x.name}
                <span className="muted">
                  {' '}
                  {[kegTypeText(u, x), x.kind === 'keg' && x.emptyG === null ? t('empty weight not known') : null]
                    .filter(Boolean)
                    .join(', ')}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {editing &&
        createPortal(
          <TypeModal type={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => void reload()} />,
          document.body,
        )}
      {deleting &&
        createPortal(
          <Confirm
            title={t('Delete "{name}"?', { name: deleting.name })}
            body={<p>{t('Kegs already kegged up in one keep its size and weight.')}</p>}
            confirm={t('Delete')}
            danger
            onClose={() => setDeleting(null)}
            onConfirm={async () => {
              try {
                await api.deleteKegType(deleting.id);
                await reload();
              } catch (err) {
                toast({ tone: 'error', title: t("Couldn't delete"), body: errorText(err) });
              }
            }}
          />,
          document.body,
        )}
    </section>
  );
}

function TypeModal({ type, onClose, onSaved }: { type: KegType | null; onClose: () => void; onSaved: () => void }) {
  const u = useUnits();
  const { toast } = useLive();
  const shown = (g: number | null) => (g === null ? '' : plain(u.weightValue(g), 2));
  const was = {
    holds: type ? (type.kind === 'keg' ? (type.capacityL === null ? '' : String(type.capacityL)) : shown(type.capacityG)) : '',
    empty: shown(type?.emptyG ?? null),
  };
  const [kind, setKind] = useState<KegKind>(type?.kind ?? 'keg');
  const [name, setName] = useState(type?.name ?? '');
  const [holds, setHolds] = useState(was.holds);
  const [empty, setEmpty] = useState(was.empty);
  const [busy, setBusy] = useState(false);
  // Grams from a box, kept exactly as they were if it wasn't changed. A blank weight isn't known.
  const grams = (text: string, before: string, g: number | null | undefined) =>
    type && text === before ? (g ?? null) : text.trim() === '' ? null : Math.round(u.weightFromDisplay(typedNumber(text)) * 10) / 10;
  const body = {
    kind,
    name: name.trim(),
    capacityL: kind === 'keg' ? typedNumber(holds) : null,
    capacityG: kind === 'co2' ? (grams(holds, was.holds, type?.capacityG) ?? NaN) : null,
    emptyG: grams(empty, was.empty, type?.emptyG),
  };
  const labels = { name: tk('Name'), capacityL: tk('Holds'), capacityG: tk('Holds'), emptyG: tk('Empty weight') };
  const check = useFormCheck(kegTypeInputSchema, body, labels);
  const failed = t("Couldn't save the type");

  const save = async () => {
    if (!check.ok(failed)) return;
    setBusy(true);
    try {
      if (type)
        await api.updateKegType(type.id, { name: body.name, capacityL: body.capacityL, capacityG: body.capacityG, emptyG: body.emptyG });
      else await api.addKegType(body);
      toast({ tone: 'success', title: t('Saved') });
      onSaved();
      onClose();
    } catch (err) {
      toast({ tone: 'error', title: failed, body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={type ? t('Edit {name}', { name: type.name }) : t('Add a keg or cylinder')} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {!type && (
          <div className="segmented" role="group" aria-label={t('Which it is')}>
            {KEG_KINDS.map((k) => (
              <button key={k} type="button" className={kind === k ? 'on' : ''} aria-pressed={kind === k} onClick={() => setKind(k)}>
                {t(KIND_LABELS[k])}
              </button>
            ))}
          </div>
        )}
        <label className="field">
          <span>{t('Name')}</span>
          <input
            className="input"
            maxLength={40}
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={kind === 'keg' ? '19 L corny' : 'CO2 6 kg'}
          />
          <FieldError error={check.errors.name} />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>{kind === 'keg' ? t('Holds (litres)') : t('It holds ({unit})', { unit: u.weightLabel })}</span>
            <input className="input num" inputMode="decimal" value={holds} onChange={(e) => setHolds(e.target.value)} />
            <FieldError error={check.errors.capacityL ?? check.errors.capacityG} />
          </label>
          <label className="field">
            <span>{t('Empty, it weighs ({unit})', { unit: u.weightLabel })}</span>
            <input className="input num" inputMode="decimal" value={empty} onChange={(e) => setEmpty(e.target.value)} />
            <FieldError error={check.errors.emptyG} />
          </label>
        </div>
        <p className="hint" style={{ margin: 0 }}>
          {kind === 'keg'
            ? t('Leave the weight blank if you don’t know it. You can take it from the scale when you keg up.')
            : t('Leave the weight blank if they differ. It’s stamped on each cylinder, often after TW or TARE.')}
        </p>
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            <Icon name="check" size={16} /> {t('Save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
