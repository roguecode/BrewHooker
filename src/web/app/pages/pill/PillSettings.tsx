import { useEffect, useState } from 'react';
import { isRaptEncrypted, measuresGravity, PILL_COLORS, temperatureDeltaIn, type Pill } from '@rapthooker/shared';
import { api, errorText } from '../../api';
import { useLive } from '../../live';
import { useUnits } from '../../units';
import { navigate } from '../../router';
import { Icon } from '../../components/Icon';
import { CollapsiblePanel, usePanelOpen } from '../../components/CollapsiblePanel';
import { Confirm } from '../../components/ui';
import { t } from '../../i18n';
import { Trans } from '../../i18n/Trans';
import { CalibrationWizard, type CalibrationStep } from './CalibrationWizard';
import { ControllerSettings } from './ControllerSettings';
import { DataSources } from './DataSources';
import { ServingUnitSettings, VesselSettings } from './VesselSettings';
import './pill.css';

export function PillSettings({ pill }: { pill: Pill }) {
  const u = useUnits();
  const { toast, upsertPill, scales } = useLive();
  const tempUnit = u.temperature;
  // A thermometer, Pressure Controller or Laser Level: no gravity to calibrate.
  const thermometer = !measuresGravity(pill.kind);
  const encrypted = isRaptEncrypted(pill.kind);
  const pressure = pill.kind === 'pressure-controller';
  const laser = pill.kind === 'laser-level';
  const tilt = pill.kind === 'tilt';
  const scale = pill.kind === 'scale';
  // Removing a scale's only platform removes the scale.
  const lastPlatform =
    scale && !scales.find((s) => s.id === pill.scale?.board)?.platforms.some((p) => p.pillId !== null && p.pillId !== pill.id);
  // The offsets as the boxes show them: rounded, so an offset whose box wasn't touched is saved as it was.
  const shownG = String(Math.round(pill.offsets.gravity * 10000) / 10);
  const shownT = String(Math.round(temperatureDeltaIn(pill.offsets.temperature, tempUnit) * 100) / 100);
  const [name, setName] = useState(pill.name);
  const [gOff, setGOff] = useState(shownG);
  const [tOff, setTOff] = useState(shownT);
  const [confirm, setConfirm] = useState<'archive' | 'delete' | null>(null);
  const [wizard, setWizard] = useState<CalibrationStep | null>(null);
  const [open, toggle] = usePanelOpen('pill.settings', false);

  // The wizard (or another browser) can change the offsets.
  useEffect(() => setGOff(shownG), [shownG]);
  useEffect(() => setTOff(shownT), [shownT]);

  const save = async (patch: Parameters<typeof api.updatePill>[1], message?: string) => {
    try {
      upsertPill(await api.updatePill(pill.id, patch));
      if (message) toast({ tone: 'success', title: message });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't save"), body: errorText(err) });
    }
  };

  return (
    <>
      <CollapsiblePanel
        open={open}
        onToggle={toggle}
        title={
          <>
            <Icon name="sliders" />{' '}
            {scale
              ? t('Platform settings')
              : laser
                ? t('Laser Level settings')
                : tilt
                  ? t('Tilt settings')
                  : pill.kind === 'temp-controller'
                    ? t('Temperature Controller settings')
                    : pill.kind === 'ferm-chamber'
                      ? t('Fermentation Chamber settings')
                      : pressure
                        ? t('Pressure Controller settings')
                        : thermometer
                          ? t('Thermometer settings')
                          : t('Pill settings')}
          </>
        }
      >
        <div className="grid two">
          <div className="stack">
            <form
              className="field"
              onSubmit={(e) => {
                e.preventDefault();
                if (name.trim()) void save({ name: name.trim() }, t('Renamed'));
              }}
            >
              <span>{t('Name')}</span>
              <div className="row" style={{ flexWrap: 'nowrap' }}>
                <input className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
                <button type="submit" className="btn" disabled={!name.trim() || name.trim() === pill.name}>
                  {t('Save')}
                </button>
              </div>
              <span className="hint">{t('Webhooks send this name, and services like Brewfather use it to tell devices apart.')}</span>
            </form>
            <div className="field">
              <span>{t('Colour')}</span>
              <div className="color-swatches">
                {PILL_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={c}
                    className={c === pill.color ? 'on' : ''}
                    style={{ background: c }}
                    onClick={() => void save({ color: c })}
                  />
                ))}
              </div>
            </div>
          </div>
          {/* A scale has nothing to offset: it's zeroed and calibrated on the scale (its own panel). */}
          {!scale && (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                const g = gOff === shownG ? pill.offsets.gravity : Number(gOff) / 1000;
                const temp = tOff === shownT ? pill.offsets.temperature : tempUnit === 'F' ? (Number(tOff) * 5) / 9 : Number(tOff);
                if (!Number.isFinite(g) || !Number.isFinite(temp)) return;
                void save({ offsets: { gravity: g, temperature: temp } }, t('Calibration saved'));
              }}
            >
              <div className="form-grid">
                {!thermometer && (
                  <label className="field">
                    <span>{t('Gravity offset (points)')}</span>
                    <input
                      className="input num"
                      type="number"
                      step="0.1"
                      min={-50}
                      max={50}
                      value={gOff}
                      onChange={(e) => setGOff(e.target.value)}
                    />
                  </label>
                )}
                <label className="field">
                  <span>{t('Temperature offset ({unit})', { unit: u.tempLabel })}</span>
                  <input
                    className="input num"
                    type="number"
                    step="0.1"
                    min={u.temperature === 'F' ? -18 : -10}
                    max={u.temperature === 'F' ? 18 : 10}
                    value={tOff}
                    onChange={(e) => setTOff(e.target.value)}
                  />
                </label>
              </div>
              <p className="hint" style={{ marginTop: 0 }}>
                {thermometer
                  ? t('Added to every reading, including history and webhooks.')
                  : pill.kind === 'ispindel'
                    ? t(
                        "Added to every reading, including history and webhooks. 1 point = 0.001 SG, so −2 turns 1.012 into 1.010. Use the iSpindel's own formula, or BrewHooker's calibration wizard, first; this is for fine-tuning.",
                      )
                    : tilt
                      ? t(
                          "Added to every reading, including history and webhooks. 1 point = 0.001 SG, so −2 turns 1.012 into 1.010. A Tilt's own calibration (in Tilt's app) isn't in what it sends: calibrate it here.",
                        )
                      : t(
                          'Added to every reading, including history and webhooks. 1 point = 0.001 SG, so −2 turns 1.012 into 1.010. Calibrate the pill in the RAPT app first; this is for fine-tuning.',
                        )}
              </p>
              <div className="row">
                <button type="submit" className="btn">
                  {t('Save calibration')}
                </button>
                {!thermometer && (
                  <button type="button" className="btn ghost" onClick={() => setWizard('water')}>
                    <Icon name="flask" size={16} /> {t('Calibration wizard')}
                  </button>
                )}
              </div>
            </form>
          )}
        </div>
        {scale && pill.scale?.container === 'keg' && (
          <>
            <hr className="divider" />
            <ServingUnitSettings pill={pill} />
          </>
        )}
        {encrypted && (
          <>
            <hr className="divider" />
            <ControllerSettings pill={pill} />
          </>
        )}
        {laser && (
          <>
            <hr className="divider" />
            <VesselSettings pill={pill} />
            <hr className="divider" />
            <ServingUnitSettings pill={pill} />
          </>
        )}
        {!thermometer && (
          <>
            <hr className="divider" />
            <DataSources pill={pill} onCalibrateTilt={() => setWizard('tilt')} />
          </>
        )}
        <hr className="divider" />
        <div className="row">
          <button
            type="button"
            className="btn"
            onClick={() => (pill.archived ? void save({ archived: false }, t('Recording again')) : setConfirm('archive'))}
          >
            <Icon name={pill.archived ? 'play' : 'archive'} size={16} /> {pill.archived ? t('Start recording again') : t('Archive')}
          </button>
          <button type="button" className="btn danger" onClick={() => setConfirm('delete')}>
            <Icon name="trash" size={16} />{' '}
            {scale
              ? t('Remove platform')
              : laser
                ? t('Remove Laser Level')
                : tilt
                  ? t('Remove Tilt')
                  : pill.kind === 'temp-controller'
                    ? t('Remove Temperature Controller')
                    : pill.kind === 'ferm-chamber'
                      ? t('Remove Fermentation Chamber')
                      : pressure
                        ? t('Remove Pressure Controller')
                        : thermometer
                          ? t('Remove thermometer')
                          : t('Remove pill')}
          </button>
        </div>
      </CollapsiblePanel>
      {wizard && <CalibrationWizard pillId={pill.id} step={wizard} onClose={() => setWizard(null)} />}
      {confirm === 'archive' && (
        <Confirm
          title={t('Archive {name}?', { name: pill.name })}
          body={
            <p>
              {t(
                'It stops being recorded and is hidden from the dashboard. Its history and brews are kept, and you can start recording again from here.',
              )}
            </p>
          }
          confirm={t('Archive')}
          onClose={() => setConfirm(null)}
          onConfirm={() => save({ archived: true }, t('Archived'))}
        />
      )}
      {confirm === 'delete' && (
        <Confirm
          title={t('Remove {name}?', { name: pill.name })}
          body={
            <p>
              {thermometer ? (
                <Trans
                  text={
                    lastPlatform
                      ? t(
                          "This removes every platform on it from the hub, with all of their readings, and the scale forgets this hub. This can't be undone. (To keep the readings, archive the platforms instead.)",
                        )
                      : scale
                        ? t(
                            "This deletes {what} and turns the platform off on the scale. This can't be undone. (To keep them, archive it instead.)",
                          )
                        : laser || encrypted
                          ? t("This deletes {what}. This can't be undone. (To keep them, archive it instead.)")
                          : t("This deletes {what}. This can't be undone. (To keep them, archive the thermometer instead.)")
                  }
                  values={{ what: <strong>{t('all of its readings')}</strong> }}
                />
              ) : (
                <Trans
                  text={t("This deletes {what}. This can't be undone. (To keep them, archive the pill instead.)")}
                  values={{ what: <strong>{t('all of its readings and brews')}</strong> }}
                />
              )}
            </p>
          }
          confirm={t('Delete everything')}
          danger
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            try {
              await api.deletePill(pill.id);
              toast({ tone: 'success', title: t('{name} removed', { name: pill.name }) });
              navigate('#/');
            } catch (err) {
              toast({ tone: 'error', title: t("Couldn't remove it"), body: errorText(err) });
            }
          }}
        />
      )}
    </>
  );
}
