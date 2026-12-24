import { useMemo, useState, type FormEvent } from 'react';
import { extractRaptThings, isRaptController, measuresGravity, type Pill } from '@rapthooker/shared';
import { api, errorText } from '../../api';
import { useLive } from '../../live';
import { t } from '../../i18n';
import { Icon } from '../../components/Icon';

/**
 * Settings specific to a RAPT Temperature Controller or RAPT Fermentation Chamber: choosing which Pills/hydrometers
 * sit inside it (to plot them together on its chart), recording only its built-in probe when a Pill is paired as its
 * RAPT sensor, and replacing its `thingName` if re-registered. A RAPT Pressure Controller only has the last.
 */
export function ControllerSettings({ pill }: { pill: Pill }) {
  const { pills, toast, upsertPill } = useLive();
  const chamberCandidates = useMemo(() => pills.filter((p) => !p.archived && measuresGravity(p.kind)), [pills]);
  const hydrometerPills = useMemo(() => pills.filter((p) => !p.archived && p.kind === 'pill'), [pills]);
  const [chamberIds, setChamberIds] = useState<string[]>(pill.chamberPillIds ?? []);
  const [probeOnly, setProbeOnly] = useState(Boolean(pill.probeOnly));
  const [linkedPillId, setLinkedPillId] = useState<string>(pill.linkedPillId ?? hydrometerPills[0]?.id ?? '');
  const [keyInput, setKeyInput] = useState('');
  const [busy, setBusy] = useState(false);

  const extracted = useMemo(() => (keyInput.trim() ? (extractRaptThings(keyInput)[0] ?? null) : null), [keyInput]);

  const toggleChamberId = (id: string) => {
    setChamberIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const saveSensor = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const useProbe = probeOnly && Boolean(linkedPillId);
      const updated = await api.updatePill(pill.id, {
        chamberPillIds: chamberIds,
        probeOnly: useProbe,
        linkedPillId: useProbe ? linkedPillId : null,
      });
      upsertPill(updated);
      toast({ tone: 'success', title: t('Saved') });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't save"), body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!extracted) return;
    setBusy(true);
    try {
      const updated = await api.updatePill(pill.id, { thingName: extracted.thingName });
      upsertPill(updated);
      if (updated.thingNameFits === false) {
        toast({ tone: 'error', title: t("This thingName doesn't fit the device.") });
        return;
      }
      setKeyInput('');
      toast({ tone: 'success', title: t('thingName updated') });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't save"), body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid two">
      {isRaptController(pill.kind) && (
        <form className="stack" onSubmit={(e) => void saveSensor(e)}>
          <h3 style={{ margin: 0, fontSize: '0.95rem' }}>{t('Pills in this fridge / chamber')}</h3>
          {chamberCandidates.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>
              {t('Add a Pill, Tilt or iSpindel first to show its readings on this chart.')}
            </p>
          ) : (
            <>
              <div className="chips" role="group" aria-label={t('Pills in this fridge / chamber')}>
                {chamberCandidates.map((p) => {
                  const on = chamberIds.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`chip${on ? ' on' : ''}`}
                      aria-pressed={on}
                      onClick={() => toggleChamberId(p.id)}
                    >
                      <span className="swatch" style={{ background: p.color }} /> {p.name}
                      {p.brew ? ` (${p.brew.name})` : ''}
                    </button>
                  );
                })}
              </div>
              <p className="hint" style={{ margin: 0 }}>
                {t('Their gravity and wort temperature appear together on this controller’s chart.')}
              </p>
            </>
          )}

          <hr className="divider" style={{ margin: '0.35rem 0' }} />
          <h3 style={{ margin: 0, fontSize: '0.95rem' }}>{t('Paired Pill sensor')}</h3>
          <label className="row" style={{ gap: '0.5rem', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={probeOnly}
              disabled={hydrometerPills.length === 0 && !probeOnly}
              onChange={(e) => setProbeOnly(e.target.checked)}
            />
            <span>{t('Built-in probe only (paired with a Pill)')}</span>
          </label>
          <p className="hint" style={{ margin: 0 }}>
            {t(
              "When a Pill is set as its sensor in RAPT, it broadcasts the Pill's temperature except briefly during each Pill transmission. Tick this to record only those built-in probe readings.",
            )}
          </p>
          {probeOnly && hydrometerPills.length > 0 && (
            <label className="field">
              <span>{t('Paired Pill on this hub')}</span>
              <select className="input" value={linkedPillId} onChange={(e) => setLinkedPillId(e.target.value)}>
                {hydrometerPills.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.raptId})
                  </option>
                ))}
              </select>
            </label>
          )}
          <div>
            <button type="submit" className="btn" disabled={busy}>
              {t('Save')}
            </button>
          </div>
        </form>
      )}

      <form className="stack" onSubmit={(e) => void saveKey(e)}>
        <h3 style={{ margin: 0, fontSize: '0.95rem' }}>
          <Icon name="key" size={15} /> {t('Update thingName')}
        </h3>
        <label className="field">
          <span>{t('New page source or thingName')}</span>
          <textarea
            className="input"
            style={{ fontFamily: 'var(--mono)', fontSize: '0.8rem' }}
            rows={2}
            placeholder={t('Paste from brew.rapt.io if you re-registered this device…')}
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
          />
        </label>
        {keyInput.trim() !== '' && !extracted && (
          <p className="hint" style={{ margin: 0, color: 'var(--warning)' }}>
            {t("No thingName found in that text. Open the device's own page on brew.rapt.io and copy its page source.")}
          </p>
        )}
        <div>
          <button type="submit" className="btn" disabled={busy || !extracted}>
            {t('Update key')}
          </button>
        </div>
      </form>
    </div>
  );
}
