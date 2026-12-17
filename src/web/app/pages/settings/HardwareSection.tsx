import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  DEFAULT_HOTSPOT_PASSWORD,
  type HardwareFeatureId,
  type HardwareFeatureNote,
  type HardwareInfo,
  type HubPlatform,
} from '@rapthooker/shared';
import { errorText, http } from '../../api';
import { bytes } from '../../format';
import { useLive } from '../../live';
import { t, tk } from '../../i18n';
import { Icon } from '../../components/Icon';
import { browserTimeZone } from '../../components/imageLinkOptions';
import './HardwareSection.css';

const COMPARE_URL = 'https://github.com/roguecode/BrewHooker/blob/main/docs/hardware.md';

const PLATFORMS: Record<HubPlatform, string> = {
  'raspberry-pi': 'Raspberry Pi',
  linux: 'Linux',
  docker: 'Docker',
  windows: 'Windows',
  macos: 'macOS',
  esp32: 'ESP32',
};

const FEATURES: Record<HardwareFeatureId, string> = {
  bluetooth: tk('Bluetooth: pills, thermometers and Tilts'),
  relays: tk('Bluetooth relays'),
  webhooks: tk('Webhooks'),
  mqtt: tk('MQTT and Home Assistant'),
  email: tk('Email notifications'),
  notifications: tk('Browser notifications'),
  screens: tk('Pictures for screens'),
  screenSetup: tk('Setting screens up'),
  ispindelSetup: tk('Setting iSpindels up'),
  usbBackups: tk('Backups to a USB stick'),
  s3Backups: tk('Backups to S3 storage'),
  selfUpdate: tk('Updating itself'),
  remoteAccess: tk('Access away from home (Tailscale)'),
  ownScreen: tk('Its own screen'),
};

const NOTES: Record<HardwareFeatureNote, string> = {
  hardware: tk('Not on this hardware'),
  coming: tk('Not yet on this hardware'),
  off: tk('Switched off'),
  setup: tk('Needs setting up'),
};

/** The time zones this browser knows, with the hub's own among them. */
function zoneList(current: string | null): string[] {
  let zones: string[] = [];
  try {
    zones = Intl.supportedValuesOf('timeZone');
  } catch {
    // An older browser: the hub's and this one's are offered.
  }
  return [...new Set([...zones, 'UTC', ...(current ? [current] : []), ...(browserTimeZone() ? [browserTimeZone()!] : [])])].sort();
}

/** What the hub runs on, its name on the network, and which features that hardware has. */
export function HardwareSection() {
  const { isOwner, toast } = useLive();
  const [info, setInfo] = useState<HardwareInfo | null>(null);
  const [name, setName] = useState('');
  const [zone, setZone] = useState('');
  const [hotspotPass, setHotspotPass] = useState('');
  const [busy, setBusy] = useState(false);
  const zones = useMemo(() => zoneList(info?.timeZone ?? null), [info?.timeZone]);

  useEffect(() => {
    let live = true;
    http.get<HardwareInfo>('/api/system/hardware').then(
      (h) => {
        if (!live) return;
        setInfo(h);
        setName(h.networkNamePending ?? h.networkName ?? '');
        // A hub still on UTC is offered this browser's time zone.
        setZone((h.timeZone === 'UTC' && h.timeZoneEditable ? browserTimeZone() : null) ?? h.timeZone ?? '');
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  if (!info) return null;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const next = await http.put<HardwareInfo>('/api/system/hardware/name', { name });
      setInfo(next);
      toast({ tone: 'success', title: t('Name saved'), body: t('The hub uses it once it restarts.') });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't save the name"), body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const saveZone = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const next = await http.put<HardwareInfo>('/api/system/hardware/time-zone', { timeZone: zone });
      setInfo(next);
      setZone(next.timeZone ?? zone);
      toast({ tone: 'success', title: t('Time zone saved') });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't save the time zone"), body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const saveHotspot = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const next = await http.put<HardwareInfo>('/api/system/hardware/hotspot-password', { password: hotspotPass });
      setInfo(next);
      setHotspotPass('');
      toast({ tone: 'success', title: t('Password saved'), body: t('{ssid} uses it from now on.', { ssid: info.hotspot?.ssid ?? '' }) });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't save the password"), body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const rows: [string, string | null][] = [
    [t('Runs on'), info.model ? `${PLATFORMS[info.platform]}: ${info.model}` : PLATFORMS[info.platform]],
    [t('System'), info.os],
    [t('Processor'), info.cpu],
    [t('Memory'), info.memoryBytes ? bytes(info.memoryBytes) : null],
  ];
  const current = info.networkName ? `${info.networkName}.local` : null;

  return (
    <section className="panel hw-section">
      <div className="panel-head">
        <div>
          <h2>
            <Icon name="cpu" /> {t('Hardware')}
          </h2>
          <p>{t('What the hub runs on, and what it can do there.')}</p>
        </div>
        <a className="btn small ghost" href={COMPARE_URL} target="_blank" rel="noreferrer">
          <Icon name="external" size={14} /> {t('Compare hardware')}
        </a>
      </div>

      <dl className="hw-facts">
        {rows
          .filter(([, value]) => value)
          .map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        {!info.networkNameEditable && current && (
          <div>
            <dt>{t('Name on the network')}</dt>
            <dd>{current}</dd>
          </div>
        )}
        {!info.timeZoneEditable && info.timeZone && (
          <div>
            <dt>{t('Time zone')}</dt>
            <dd>{info.timeZone}</dd>
          </div>
        )}
      </dl>

      {info.networkNameEditable && (
        <form className="row hw-name" onSubmit={save}>
          <label className="field">
            <span>{t('Name on the network')}</span>
            <span className="row hw-name-input">
              <input
                className="input"
                value={name}
                maxLength={40}
                disabled={!isOwner || busy}
                onChange={(e) => setName(e.target.value.toLowerCase())}
              />
              <span className="muted">.local</span>
            </span>
            <span className="hint">
              {info.networkNamePending
                ? t('{name}.local from the next restart (now {current}).', { name: info.networkNamePending, current: current ?? '-' })
                : t('Lower-case letters, digits and hyphens. If another device already has the name, the hub adds -esp to it.')}
            </span>
          </label>
          {isOwner && (
            <button type="submit" className="btn" disabled={busy || !name || name === (info.networkNamePending ?? info.networkName)}>
              {t('Save')}
            </button>
          )}
        </form>
      )}

      {info.timeZoneEditable && (
        <form className="row hw-name" onSubmit={saveZone}>
          <label className="field">
            <span>{t('Time zone')}</span>
            <select className="input" value={zone} disabled={!isOwner || busy} onChange={(e) => setZone(e.target.value)}>
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
            <span className="hint">{t('Daily backups go by it.')}</span>
          </label>
          {isOwner && (
            <button type="submit" className="btn" disabled={busy || !zone || zone === info.timeZone}>
              {t('Save')}
            </button>
          )}
        </form>
      )}

      {info.hotspot && (
        <>
          {info.hotspot.defaultPassword && (
            <div className="notice warning">
              <Icon name="alert" />
              <p className="grow">
                {t(
                  "{ssid}, the hub's own Wi-Fi, still has the password anyone can look up ({password}): anyone nearby can join it when it comes on. Give it your own.",
                  { ssid: info.hotspot.ssid, password: DEFAULT_HOTSPOT_PASSWORD },
                )}
              </p>
            </div>
          )}
          <form className="row hw-name" onSubmit={saveHotspot}>
            <label className="field">
              <span>{t('Hotspot password')}</span>
              <input
                className="input"
                value={hotspotPass}
                minLength={8}
                maxLength={63}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                onChange={(e) => setHotspotPass(e.target.value)}
              />
              <span className="hint">
                {t(
                  "For {ssid}, the hub's own Wi-Fi, which comes on when it's off its network so a phone can set it up. 8 to 63 characters. It's also on the microSD card, in hotspot-password.txt.",
                  { ssid: info.hotspot.ssid },
                )}
              </span>
            </label>
            <button type="submit" className="btn" disabled={busy || hotspotPass.trim().length < 8}>
              {t('Save')}
            </button>
          </form>
        </>
      )}

      <h3 className="hw-title">{t('Features')}</h3>
      <ul className="hw-features">
        {info.features.map((f) => (
          <li key={f.id} className={f.available ? 'on' : 'off'}>
            <Icon name={f.available ? 'check' : 'x'} size={16} />
            <span className="spacer">{t(FEATURES[f.id])}</span>
            {f.note && <span className="hint">{t(NOTES[f.note])}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
