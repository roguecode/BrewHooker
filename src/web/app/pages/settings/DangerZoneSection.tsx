import { useEffect, useState } from 'react';
import type { HardwareInfo } from '@rapthooker/shared';
import { errorText, http } from '../../api';
import { useLive } from '../../live';
import { t } from '../../i18n';
import { Icon } from '../../components/Icon';
import { Modal } from '../../components/ui';
import './DangerZoneSection.css';

/** What has to be typed before it goes ahead (the API wants the same). */
const WORD = 'wipe';

function ResetModal({ screen, onClose }: { screen: boolean; onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = async () => {
    setBusy(true);
    setError(null);
    try {
      await http.post('/api/system/factory-reset', { confirm: WORD });
      setDone(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Modal title={t('Resetting the hub')} onClose={onClose}>
        <div className="stack">
          <p>
            {screen
              ? t(
                  "The hub is emptying its microSD card and restarting as new. It leaves your Wi-Fi, so this page won't reach it again: its screen shows the set-up.",
                )
              : t(
                  "The hub is emptying its microSD card and restarting as new. It forgets your Wi-Fi: on a network cable it's back at brewhooker.local, otherwise it opens its set-up hotspot.",
                )}
          </p>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={onClose}>
              {t('Close')}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={t('Reset to factory settings?')} onClose={busy ? () => undefined : onClose}>
      <div className="stack">
        <div className="notice danger">
          <Icon name="alert" />
          <div className="grow">
            <strong>{t("This deletes everything on the hub's microSD card, for good.")}</strong>
            <p>
              {t(
                'Every device, brew and reading, webhooks, alerts, settings and the owner PIN, and the backups and logs on the card. There is no undo.',
              )}
            </p>
            <p>
              {screen
                ? t(
                    "The hub's Wi-Fi, name and time zone go too: it leaves your network and starts its set-up on its screen, as when it was new. The firmware stays.",
                  )
                : t("The hub's Wi-Fi, name and time zone go too: it starts its set-up, as when it was new. The firmware stays.")}
            </p>
          </div>
        </div>
        <div className="sys-action">
          <p className="grow">{t('To keep any of it, download a backup first. It can be restored on this hub or another.')}</p>
          <a className="btn" href="/api/backups/now.db" download>
            <Icon name="download" size={16} /> {t('Download a copy now')}
          </a>
        </div>
        <label className="field">
          <span>{t('Type {word} to confirm', { word: WORD })}</span>
          <input
            className="input"
            value={typed}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(e) => setTyped(e.target.value)}
          />
        </label>
        {error && (
          <div className="notice danger">
            <Icon name="alert" />
            <p className="grow">
              <strong>{t("That didn't work.")}</strong> {error}
            </p>
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="btn danger" disabled={busy || typed.trim().toLowerCase() !== WORD} onClick={() => void reset()}>
            <Icon name="trash" size={16} /> {t('Delete everything and reset')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Putting a hub that can (an ESP32 board) back as it came, before it goes to someone else. Last on the page. */
export function DangerZoneSection() {
  const { isOwner } = useLive();
  const [info, setInfo] = useState<HardwareInfo | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let live = true;
    http.get<HardwareInfo>('/api/system/hardware').then(
      (h) => live && setInfo(h),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  if (!info?.factoryResettable || !isOwner) return null;
  const screen = info.features.some((f) => f.id === 'ownScreen' && f.available);

  return (
    <section className="panel danger-zone">
      <div className="panel-head">
        <div>
          <h2>
            <Icon name="alert" /> {t('Danger zone')}
          </h2>
          <p>{t('For when the hub goes to someone else.')}</p>
        </div>
      </div>
      <div className="sys-action">
        <div className="grow">
          <h3>{t('Reset to factory settings')}</h3>
          <p>
            {screen
              ? t(
                  'Deletes everything on the microSD card and puts every setting back as it came. The hub then starts its set-up on its screen, as when it was new.',
                )
              : t(
                  'Deletes everything on the microSD card and puts every setting back as it came. The hub then starts its set-up, as when it was new.',
                )}
          </p>
        </div>
        <button type="button" className="btn danger" onClick={() => setOpen(true)}>
          <Icon name="trash" size={16} /> {t('Reset…')}
        </button>
      </div>
      {open && <ResetModal screen={screen} onClose={() => setOpen(false)} />}
    </section>
  );
}
