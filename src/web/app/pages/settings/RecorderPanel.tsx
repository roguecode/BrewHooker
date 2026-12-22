import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  extractRaptThings,
  matchRaptThings,
  pressureIn,
  RAPT_THING_BOOKMARKLET,
  RAPT_THING_CONSOLE_SNIPPET,
  type BluetoothRecording,
  type DeviceKind,
  type RecordedDevice,
} from '@rapthooker/shared';
import { errorText, http } from '../../api';
import { useLive } from '../../live';
import { num, timeOnly, useNow } from '../../format';
import { t, tp } from '../../i18n';
import { Trans } from '../../i18n/Trans';
import { Icon } from '../../components/Icon';
import { SignalBars } from '../../components/ui';
import { copyText } from './copy';

const URL = '/api/bluetooth/recording';
const NEW_DEVICE_ISSUE = 'https://github.com/roguecode/BrewHooker/issues/new?template=new-device.yml';
const DISCORD = 'https://discord.gg/qyaY6QXjdh';
const RAPT_PORTAL = 'https://brew.rapt.io';
const POLL_MS = 2000;
/** Company ids worth naming. A device the hub can't read yet that sends RAPT's or KegLand's is ticked to start with. */
const COMPANIES: Record<string, string> = { '0x4152': 'RAPT', '0x454b': 'KegLand', '0x004c': 'Apple' };
const KEGLAND = new Set(['0x4152', '0x454b']);
const DEVICES: Record<DeviceKind, string> = {
  pill: 'RAPT Pill',
  thermometer: 'RAPT Thermometer',
  'temp-controller': 'RAPT Temperature Controller',
  'ferm-chamber': 'RAPT Fermentation Chamber',
  'pressure-controller': 'RAPT Pressure Controller',
  ispindel: 'iSpindel',
  tilt: 'Tilt',
  'laser-level': 'RAPT Laser Level',
};

/** m:ss */
const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const suggested = (d: RecordedDevice) => !d.known && Object.keys(d.manufacturer).some((id) => KEGLAND.has(id));
/**
 * RAPT data whose version byte (after "PT") is 0xB_, except 0xB7 (a plaintext Pill summary): encrypted with the
 * device's thingName. Only shown for devices the hub can't read yet.
 */
const encrypted = (d: RecordedDevice) => !d.known && /^5054b(?!7)[0-9a-f]/i.test(d.manufacturer['0x4152'] ?? '');

/** How to find a RAPT device's thingName, which newer ones encrypt their adverts with. */
function ThingNameHelp({ devices }: { devices: readonly RecordedDevice[] }) {
  const { toast } = useLive();
  const [paste, setPaste] = useState('');
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const autoOpened = useRef(false);
  const hasEncrypted = devices.some(encrypted);

  useEffect(() => {
    if (hasEncrypted && !autoOpened.current && detailsRef.current) {
      autoOpened.current = true;
      detailsRef.current.open = true;
    }
  }, [hasEncrypted]);

  const matches = useMemo(() => (paste.trim() ? matchRaptThings(extractRaptThings(paste), devices) : []), [paste, devices]);

  const copy = async (text: string) => {
    const ok = await copyText(text);
    toast(ok ? { tone: 'success', title: t('Copied') } : { tone: 'error', title: t("Couldn't copy"), body: text });
  };

  return (
    <details ref={detailsRef} className="bt-thing">
      <summary>{t('A RAPT device? Find its thingName')}</summary>
      <p>{t('Newer RAPT devices encrypt what they send, and their thingName is the key. To get it without developer tools:')}</p>
      <ol>
        <li>
          <Trans
            text={t("On a computer, sign in to {site} and open the device's own page.")}
            values={{
              site: (
                <a href={RAPT_PORTAL} target="_blank" rel="noreferrer">
                  brew.rapt.io
                </a>
              ),
            }}
          />
        </li>
        <li>{t('Right-click the page, choose View page source (Ctrl+U, or ⌥⌘U on a Mac), select all and copy.')}</li>
        <li>
          {t('Paste it below — nothing leaves this browser:')}
          <div className="bt-thing-box">
            <textarea
              className="input bt-thing-paste"
              rows={3}
              aria-label={t('Page source')}
              placeholder={t('Paste the page source (or thingName) here…')}
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              onDrop={(e) => {
                const file = e.dataTransfer?.files?.[0];
                if (!file) return;
                e.preventDefault();
                void file.text().then(setPaste, () => undefined);
              }}
            />
            {paste && (
              <div className="bt-thing-clear">
                <button type="button" className="btn small ghost" onClick={() => setPaste('')}>
                  {t('Clear')}
                </button>
              </div>
            )}
          </div>
          {paste.trim() !== '' &&
            (matches.length === 0 ? (
              <p className="bt-warn">
                {t("No thingName found in that text. Open the device's own page on brew.rapt.io and copy its page source.")}
              </p>
            ) : (
              <div className="bt-thing-results">
                {matches.map((m) => {
                  const meta = [m.name ?? m.deviceType, m.mac].filter(Boolean).join(' · ');
                  return (
                    <div key={m.thingName} className="bt-thing-match">
                      {(meta || m.verified) && (
                        <div className="bt-thing-meta">
                          {meta && <span>{meta}</span>}
                          {m.verified && m.matchedAddress && (
                            <span className="chip success">
                              {m.pressureKpa != null
                                ? t('Matches {address} ({pressure}, {temp})', {
                                    address: m.matchedAddress,
                                    pressure: `${num(pressureIn(m.pressureKpa, 'psi'), 1, 1)} psi`,
                                    temp: m.temperatureC === null ? '–' : `${num(m.temperatureC, 1, 1)} °C`,
                                  })
                                : m.temperatureC !== null
                                  ? t('Matches {address} ({temp})', {
                                      address: m.matchedAddress,
                                      temp: `${num(m.temperatureC, 1, 1)} °C`,
                                    })
                                  : t('Matches {address}', { address: m.matchedAddress })}
                            </span>
                          )}
                        </div>
                      )}
                      <div className="bt-snippet">
                        <code>{m.thingName}</code>
                        <button type="button" className="btn small primary" onClick={() => void copy(m.thingName)}>
                          <Icon name="copy" size={14} /> {t('Copy')}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
        </li>
      </ol>
      <p className="bt-warn">
        <Trans
          text={t(
            "Don't post your thingName in a public GitHub issue — the RAPT app uses it to connect to the device too. Send it privately on {discord} instead.",
          )}
          values={{
            discord: (
              <a href={DISCORD} target="_blank" rel="noreferrer">
                Discord
              </a>
            ),
          }}
        />
      </p>
      <details className="bt-thing-more">
        <summary>{t('Other ways: bookmarklet or browser console')}</summary>
        <p>
          <Trans
            text={t("Drag {bookmarklet} to your bookmarks bar, then click it on the device's page at brew.rapt.io.")}
            values={{
              bookmarklet: (
                <a
                  ref={(a) => a?.setAttribute('href', RAPT_THING_BOOKMARKLET)}
                  className="btn small"
                  onClick={(e) => {
                    e.preventDefault();
                    toast({ tone: 'info', title: t('Drag this button to your bookmarks bar, then click it on brew.rapt.io') });
                  }}
                >
                  {t('Get RAPT thingName')}
                </a>
              ),
            }}
          />
        </p>
        <p>{t('Or press F12 on that page, open the Console tab and run:')}</p>
        <div className="bt-snippet">
          <code>{RAPT_THING_CONSOLE_SNIPPET}</code>
          <button type="button" className="btn small" onClick={() => void copy(RAPT_THING_CONSOLE_SNIPPET)}>
            <Icon name="copy" size={14} /> {t('Copy')}
          </button>
        </div>
      </details>
    </details>
  );
}

function DeviceRow({ d, ticked, onTick }: { d: RecordedDevice; ticked: boolean; onTick: (on: boolean) => void }) {
  const data = [
    ...Object.entries(d.manufacturer).map(([id, hex]) => [COMPANIES[id] ? `${COMPANIES[id]} ${id}` : id, hex] as const),
    ...Object.entries(d.serviceData).map(([uuid, hex]) => [uuid, hex] as const),
  ];
  return (
    <label className="list-item bt-device">
      <input type="checkbox" checked={ticked} onChange={(e) => onTick(e.target.checked)} />
      <div className="grow">
        <h4>
          {d.name ?? d.deviceType ?? d.address}
          {d.known && <span className="chip success">{t('Already supported: {device}', { device: DEVICES[d.known] })}</span>}
          {encrypted(d) && <span className="chip warning">{t('Encrypted')}</span>}
        </h4>
        <p>
          {d.name || d.deviceType ? `${d.address} · ` : ''}
          {d.rssi !== null ? `${d.rssi} dBm · ` : ''}
          {tp(d.changes, '{count} change', '{count} changes')}
        </p>
        {data.map(([key, hex]) => (
          <code key={key} className="bt-data">
            {key}: {hex}
          </code>
        ))}
      </div>
      <SignalBars rssi={d.rssi} />
    </label>
  );
}

/**
 * Recording everything the hub hears, to share when asking for a new device to be supported: what the device sends,
 * with notes of what was done to it meanwhile. Owner only.
 */
export function RecorderPanel() {
  const { toast } = useLive();
  const [rec, setRec] = useState<BluetoothRecording | null>(null);
  /** Ticks the owner changed; the rest go by suggested(). */
  const [ticks, setTicks] = useState<Map<string, boolean>>(new Map());
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const now = useNow(1000);

  const load = useCallback(() => http.get<BluetoothRecording>(URL).then(setRec, () => undefined), []);
  useEffect(() => void load(), [load]);
  const recording = rec?.state === 'recording';
  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [recording, load]);

  const act = async (request: () => Promise<BluetoothRecording>, after?: () => void) => {
    setBusy(true);
    try {
      setRec(await request());
      after?.();
    } catch (err) {
      toast({ tone: 'error', title: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  const start = () =>
    act(
      () => http.post<BluetoothRecording>(URL),
      () => setTicks(new Map()),
    );
  const addNote = () =>
    act(
      () => http.post<BluetoothRecording>(`${URL}/notes`, { text: note.trim() }),
      () => setNote(''),
    );

  if (!rec) return null;
  const ticked = (d: RecordedDevice) => ticks.get(d.address) ?? suggested(d);
  const chosen = rec.devices.filter(ticked).map((d) => d.address);
  const started = rec.startedAt ?? now;

  return (
    <>
      <h3 className="bt-heading">{t('Record a new device')}</h3>
      <p className="hint">
        {t(
          "Got a Bluetooth brewing device BrewHooker can't read yet? Record what the hub hears from it and share the file in a GitHub issue, so support can be added.",
        )}
      </p>

      {rec.state === 'idle' ? (
        <div className="bt-recorder">
          <ol className="bt-steps">
            <li>{t('Switch the device on and put it next to the hub.')}</li>
            <li>
              {t(
                'Start recording, then change what it measures or its settings a few times, adding a note each time (say, "in iced water" or "set to 18 °C").',
              )}
            </li>
            <li>{t('Stop, tick your device and download the file.')}</li>
          </ol>
          <p className="hint">
            {t(
              "While it records, for up to an hour, the hub listens to everything nearby. That keeps the Bluetooth radio busier, which can slow a Pi 3's Wi-Fi.",
            )}
          </p>
          <div>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void start()}>
              <Icon name="play" size={16} /> {t('Start recording')}
            </button>
          </div>
        </div>
      ) : (
        <div className="bt-recorder">
          <div className="bt-rec-head">
            {recording ? (
              <span className="chip danger">
                <span className="bt-rec-dot" /> {t('Recording')} {clock(now - started)}
              </span>
            ) : (
              <span className="chip">{t('Recorded {time}', { time: clock((rec.stoppedAt ?? now) - started) })}</span>
            )}
            {recording && rec.endsAt !== null ? (
              <span className="muted small bt-rec-ends">{t('Stops by itself at {time}', { time: timeOnly(rec.endsAt) })}</span>
            ) : (
              <span className="bt-rec-ends" />
            )}
            {recording ? (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void act(() => http.post<BluetoothRecording>(`${URL}/stop`))}
              >
                <Icon name="stop" size={16} /> {t('Stop')}
              </button>
            ) : (
              <>
                <button type="button" className="btn" disabled={busy} onClick={() => void start()}>
                  <Icon name="play" size={16} /> {t('Record again')}
                </button>
                <button
                  type="button"
                  className="btn ghost danger"
                  disabled={busy}
                  onClick={() => void act(() => http.del<BluetoothRecording>(URL))}
                >
                  <Icon name="trash" size={16} /> {t('Discard')}
                </button>
              </>
            )}
          </div>

          {rec.radioError && (
            <p className="bt-warn">{t('Only what relays pass on is being recorded: {reason}', { reason: rec.radioError })}</p>
          )}
          {rec.full && <p className="bt-warn">{t("The recording is full, so it isn't keeping everything it hears.")}</p>}

          {recording && (
            <form
              className="bt-note"
              onSubmit={(e) => {
                e.preventDefault();
                if (note.trim()) void addNote();
              }}
            >
              <input
                className="input"
                aria-label={t('Note')}
                placeholder={t('What did you just do? (say, "set to 18 °C")')}
                value={note}
                maxLength={200}
                onChange={(e) => setNote(e.target.value)}
              />
              <button type="submit" className="btn" disabled={busy || !note.trim()}>
                <Icon name="note" size={16} /> {t('Add note')}
              </button>
            </form>
          )}
          {rec.notes.length > 0 && (
            <ul className="bt-notes">
              {rec.notes.map((n) => (
                <li key={n.at}>
                  <code>{clock(n.at - started)}</code> {n.text}
                </li>
              ))}
            </ul>
          )}

          <p className="hint">
            {rec.deviceCount === 0
              ? t('Nothing heard yet.')
              : tp(
                  rec.deviceCount,
                  '{count} device heard. Yours is likely to have the strongest signal, at the top.',
                  '{count} devices heard. Yours is likely to have the strongest signal, at the top.',
                )}
          </p>
          {rec.devices.length > 0 && (
            <div className="list bt-devices">
              {rec.devices.map((d) => (
                <DeviceRow key={d.address} d={d} ticked={ticked(d)} onTick={(on) => setTicks((m) => new Map(m).set(d.address, on))} />
              ))}
            </div>
          )}

          {rec.state === 'stopped' && (
            <>
              <p className="hint">
                {t(
                  'The file has what the devices you tick sent, with their Bluetooth addresses, and your notes. Nothing about any other device.',
                )}
              </p>
              <div className="bt-rec-actions">
                {chosen.length > 0 ? (
                  <a className="btn primary" href={`${URL}/file?devices=${encodeURIComponent(chosen.join(','))}`} download>
                    <Icon name="download" size={16} /> {tp(chosen.length, 'Download {count} device', 'Download {count} devices')}
                  </a>
                ) : (
                  <button type="button" className="btn primary" disabled>
                    <Icon name="download" size={16} /> {t('Tick a device to download')}
                  </button>
                )}
                <a className="btn" href={NEW_DEVICE_ISSUE} target="_blank" rel="noreferrer">
                  <Icon name="external" size={16} /> {t('Open a GitHub issue')}
                </a>
              </div>
            </>
          )}
        </div>
      )}
      <ThingNameHelp devices={rec.devices} />
    </>
  );
}
