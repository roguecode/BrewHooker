import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  SCALE_SETUP_STEPS,
  type FoundScale,
  type ScaleHotspot,
  type ScaleSetupInput,
  type ScaleSetupProgress,
  type ScaleSetupStep,
  type ScalesInfo,
  type ScaleUsbId,
  type ScaleUsbStatus,
} from '@rapthooker/shared';
import { errorText } from '../../api';
import { useLive, useLiveMessages } from '../../live';
import { duration, timeAgo, useNow } from '../../format';
import { href } from '../../router';
import { t } from '../../i18n';
import { Icon } from '../../components/Icon';
import { Confirm } from '../../components/ui';
import { DeviceIntro } from './DeviceArt';
import { SCALE_SETUP_ERRORS, SCALE_STEP_LABELS, scalesApi } from './scalesApi';

/** While the tab is open, the hub is asked to keep looking this often, and the USB ports are checked this often. */
const WATCH_EVERY_MS = 30_000;
const USB_EVERY_MS = 8_000;

/**
 * Adding a RogueBrew Scale: one plugged into the hub's USB (a board that runs the scale firmware is given the Wi-Fi over
 * it; a new one gets its firmware first, which the hub downloads from the firmware's releases on GitHub), one in setup
 * mode nearby (its own Wi-Fi), one on the network already (set up from its own page, or another hub's), or by its
 * address. The hub does the rest: it gets the scale onto the Wi-Fi, gives it the hub's key, and adds a device for each
 * platform.
 */
export function ScalePanel({ onAdded }: { onAdded: () => void }) {
  const { isOwner, connection, toast, scales } = useLive();
  const [info, setInfo] = useState<ScalesInfo | null>(null);
  const [usb, setUsb] = useState<ScaleUsbStatus | null>(null);
  const [found, setFound] = useState<FoundScale[]>([]);
  const [hotspots, setHotspots] = useState<ScaleHotspot[]>([]);
  const [scannedAt, setScannedAt] = useState<number | null>(null);
  const [setup, setSetup] = useState<ScaleSetupProgress | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The last set-up over USB, to try again as the board picked when the hub couldn't tell which it is.
  const [lastUsb, setLastUsb] = useState<Extract<ScaleSetupInput, { via: 'usb' }> | null>(null);

  const load = useCallback(async () => {
    try {
      const i = await scalesApi.info();
      setInfo(i);
      setFound(i.found);
      setHotspots(i.hotspots);
      setScannedAt(i.scannedAt);
      setSetup((cur) => (i.setup && (!cur || i.setup.updatedAt >= cur.updatedAt) ? i.setup : cur));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, []);

  useEffect(() => {
    if (connection === 'open') void load();
  }, [connection, load]);

  const running = setup?.state === 'running';
  const refreshUsb = useCallback(() => void scalesApi.usb().then(setUsb, () => undefined), []);
  // Looks now, and keeps looking while this is open: the network, setup hotspots and the hub's USB.
  useEffect(() => {
    if (!isOwner || running) return;
    void scalesApi.discover().then(
      (r) => setFound(r.found),
      () => undefined,
    );
    const look = () => {
      if (info?.wifi.canSetUp)
        void scalesApi.scan().then(
          (r) => (setHotspots(r.hotspots), setScannedAt(r.scannedAt)),
          () => undefined,
        );
    };
    look();
    refreshUsb();
    const a = window.setInterval(look, WATCH_EVERY_MS);
    const b = window.setInterval(refreshUsb, USB_EVERY_MS);
    return () => {
      window.clearInterval(a);
      window.clearInterval(b);
    };
  }, [isOwner, running, info?.wifi.canSetUp, refreshUsb]);

  useLiveMessages((msg) => {
    if (msg.type === 'scales-found') {
      setFound(msg.found);
      setHotspots(msg.hotspots);
      setScannedAt(msg.scannedAt);
    } else if (msg.type === 'scale-setup') {
      setSetup(msg.setup);
    }
  });

  const ended = setup && setup.state !== 'running' ? setup.id : null;
  useEffect(() => {
    if (ended && isOwner) void scalesApi.forget(ended).catch(() => undefined);
  }, [ended, isOwner]);

  const start = async (input: ScaleSetupInput) => {
    if (input.via === 'usb') setLastUsb(input);
    try {
      const started = await scalesApi.setup(input);
      // A quick one (a scale on the network) can have finished, and said so, before this answer got here.
      setSetup((cur) => (cur?.id === started.id && cur.updatedAt >= started.updatedAt ? cur : started));
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't start setting the scale up"), body: errorText(err) });
    }
  };

  return (
    <div className="stack">
      <DeviceIntro icon="scale" name="RogueBrew Scale">
        {t(
          "Weighs a CO2 cylinder or a keg (up to four on one scale) with load cells, so the hub knows what's left. It also passes on what it hears over Bluetooth, like a relay.",
        )}{' '}
        <a href="https://github.com/roguecode/BrewHooker/blob/main/docs/roguebrew-scale.md" target="_blank" rel="noreferrer">
          {t('More about it')}
        </a>
      </DeviceIntro>

      {loadError && (
        <div className="notice danger">
          <Icon name="alert" />
          <p>{loadError}</p>
        </div>
      )}

      {setup ? (
        <ScaleSetupProgressPanel
          progress={setup}
          onDismiss={() => setSetup(null)}
          onAdded={onAdded}
          onPick={lastUsb && setup.via === 'usb' ? (model) => void start({ ...lastUsb, model }) : undefined}
        />
      ) : !isOwner ? (
        <a className="btn" href="#/settings">
          <Icon name="lock" /> {t('Sign in to set one up')}
        </a>
      ) : !info ? (
        <div className="skeleton" style={{ height: '10rem' }} aria-busy="true" />
      ) : (
        <>
          <UsbSection usb={usb} info={info} onStart={start} onChanged={refreshUsb} />
          <NetworkSection found={found} onStart={start} />
          <HotspotSection info={info} hotspots={hotspots} scannedAt={scannedAt} onStart={start} />
          <AddressSection onStart={start} />
        </>
      )}

      {scales.length > 0 && (
        <section className="stack" aria-label={t('Your scales')}>
          <h4>{t('Your scales')}</h4>
          <ul className="hotspot-list">
            {scales.map((s) => (
              <li key={s.id}>
                <div className="hotspot">
                  <Icon name="scale" size={16} />
                  <span className="grow">
                    <strong>{s.name}</strong>
                    <span className="small muted num"> · {s.ip ?? s.hostname}</span>
                  </span>
                  {s.platforms
                    .filter((p) => p.pillId)
                    .map((p) => (
                      <a key={p.index} className="chip" href={href.pill(p.pillId!)}>
                        {p.name}
                      </a>
                    ))}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Section({
  title,
  icon,
  children,
  tools,
}: {
  title: string;
  icon: 'usb' | 'wifi' | 'scale' | 'hash';
  children: ReactNode;
  tools?: ReactNode;
}) {
  return (
    <section className="device-hotspots" aria-label={title}>
      <div className="row">
        <h4 className="grow">
          <Icon name={icon} size={16} /> {title}
        </h4>
        {tools}
      </div>
      {children}
    </section>
  );
}

/** Boards on the hub's USB: a scale already (it answered), or a board to put the firmware on. */
function UsbSection({
  usb,
  info,
  onStart,
  onChanged,
}: {
  usb: ScaleUsbStatus | null;
  info: ScalesInfo;
  onStart: (i: ScaleSetupInput) => Promise<void>;
  /** Something was done to a board over the USB: look at the ports again. */
  onChanged: () => void;
}) {
  const { toast } = useLive();
  const [picked, setPicked] = useState<string | null>(null);
  const [resetting, setResetting] = useState<ScaleUsbId | null>(null);
  const [busy, setBusy] = useState(false);
  if (!usb) return null;
  const ports = usb.ports.filter((p) => p.likely);
  const chosen = picked ? (usb.scales[picked] ?? null) : null;
  // It runs the scale firmware and updates itself: it only needs the Wi-Fi and the hub's key, over the USB.
  const ready = chosen !== null && (chosen.api ?? 1) >= 2;
  const tools = chosen !== null && (chosen.api ?? 1) >= 3;

  const hotspot = async (port: string) => {
    setBusy(true);
    try {
      const r = await scalesApi.usbCommand({ command: 'hotspot', port });
      toast({
        tone: 'success',
        title: t('Its setup hotspot is open'),
        body: t('{ssid}, for {minutes} minutes. It shows under In setup mode nearby.', { ssid: r.ssid ?? '', minutes: r.minutes ?? 15 }),
      });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't open its setup hotspot"), body: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={t('Plugged into this hub')} icon="usb">
      {!usb.canSetUp ? (
        <p className="small muted">{t("This hub can't set boards up over USB (it needs esptool, which the Pi installer adds).")}</p>
      ) : ports.length === 0 ? (
        <p className="device-listening small">
          <span className="radar-dot" aria-hidden="true" />{' '}
          {t('None yet. Plug the scale’s board into one of the hub’s USB ports with a cable that carries data.')}
        </p>
      ) : (
        <>
          <ul className="hotspot-list">
            {ports.map((p) => {
              const scale = usb.scales[p.path];
              return (
                <li key={p.path}>
                  <label className={`hotspot${picked === p.path ? ' on' : ''}`}>
                    <input type="radio" name="scale-port" checked={picked === p.path} onChange={() => setPicked(p.path)} />
                    <Icon name="usb" size={16} />
                    <span className="grow">
                      <strong>{scale ? scale.name || 'RogueBrew Scale' : p.name}</strong>
                      <span className="small muted num"> · {p.path}</span>
                      {scale && <span className="small muted"> · {t('firmware {version}', { version: scale.firmware })}</span>}
                      {scale?.claimed && <span className="small muted"> · {t('has a hub: {hub}', { hub: scale.hub || '?' })}</span>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <p className="hint">
            {ready
              ? t(
                  'It runs the scale firmware already, so the hub only gives it your Wi-Fi and its key over the USB. That works for a scale another hub has too, and keeps its calibration.',
                )
              : t(
                  'A new board: hold its BOOT button while you plug it in, the first time only. Setting it up puts the firmware on it; one set up before keeps its calibration.',
                )}{' '}
            {ready
              ? null
              : info.firmware
                ? t('The hub puts firmware {version} on it, from GitHub.', { version: info.firmware })
                : (info.firmwareProblem ?? t('The hub downloads the firmware from GitHub, so it needs to be online.'))}
          </p>
          {picked && chosen && tools && (
            <div className="row">
              <button type="button" className="btn small" disabled={busy} onClick={() => void hotspot(picked)}>
                <Icon name="wifi" size={14} /> {t('Open its setup hotspot')}
              </button>
              <button type="button" className="btn small danger" disabled={busy} onClick={() => setResetting(chosen)}>
                <Icon name="trash" size={14} /> {t('Factory reset')}
              </button>
            </div>
          )}
          {picked && (
            <WifiForm key={picked} info={info} label={t('Set it up')} onStart={(w) => onStart({ via: 'usb', port: picked, ...w })} />
          )}
        </>
      )}
      {resetting && picked && (
        <Confirm
          title={t('Factory reset {name}?', { name: resetting.name || 'RogueBrew Scale' })}
          body={
            <p>
              {t(
                "It forgets everything: its Wi-Fi, the hub that has it, its calibration, its settings and its log. This can't be undone. What this hub recorded from it stays here.",
              )}
            </p>
          }
          confirm={t('Factory reset')}
          danger
          onClose={() => setResetting(null)}
          onConfirm={async () => {
            try {
              await scalesApi.usbCommand({ command: 'factory-reset', port: picked, id: resetting.id });
              toast({ tone: 'success', title: t('The scale has been reset'), body: t('It restarts with its setup hotspot open.') });
              onChanged();
            } catch (err) {
              toast({ tone: 'error', title: t("Couldn't reset the scale"), body: errorText(err) });
            }
          }}
        />
      )}
    </Section>
  );
}

/** Scales on the network that this hub hasn't got: unclaimed ones are added at once, another hub's after a yes at the scale. */
function NetworkSection({ found, onStart }: { found: FoundScale[]; onStart: (i: ScaleSetupInput) => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <Section title={t('On your network')} icon="scale">
      {found.length === 0 ? (
        <p className="small muted">{t('No scales on your network that this hub hasn’t got.')}</p>
      ) : (
        <ul className="hotspot-list">
          {found.map((f) => (
            <li key={f.id}>
              <div className="hotspot">
                <Icon name="scale" size={16} />
                <span className="grow">
                  <strong>{f.hostname}</strong>
                  <span className="small muted num"> · {f.ip}</span>
                  {f.claimed && <span className="small muted"> · {t('has a hub: {hub}', { hub: f.hub || '?' })}</span>}
                </span>
                <button
                  type="button"
                  className="btn small"
                  disabled={busy !== null}
                  onClick={async () => {
                    setBusy(f.id);
                    await onStart({ via: 'lan', address: f.ip, name: '' });
                    setBusy(null);
                  }}
                >
                  {busy === f.id ? <span className="spinner" aria-hidden="true" /> : <Icon name="plus" size={14} />}{' '}
                  {f.claimed ? t('Take it over') : t('Add')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Scales in setup mode, from the hub's Wi-Fi scans. */
function HotspotSection({
  info,
  hotspots,
  scannedAt,
  onStart,
}: {
  info: ScalesInfo;
  hotspots: ScaleHotspot[];
  scannedAt: number | null;
  onStart: (i: ScaleSetupInput) => Promise<void>;
}) {
  const now = useNow(5000);
  const [picked, setPicked] = useState<string | null>(null);
  if (!info.wifi.canSetUp) return null;
  const target = hotspots.find((h) => h.ssid === picked) ?? (hotspots.length === 1 ? hotspots[0]! : null);
  return (
    <Section
      title={t('In setup mode nearby')}
      icon="wifi"
      tools={<span className="small muted">{scannedAt ? t('Looked {ago}', { ago: timeAgo(scannedAt, now) }) : t('Looking…')}</span>}
    >
      {hotspots.length === 0 ? (
        <p className="device-listening small">
          <span className="radar-dot" aria-hidden="true" />{' '}
          {t(
            'None yet. A scale with no Wi-Fi opens one called RogueBrew-Scale-…. To open it again, unplug the scale and plug it back in three times (a few seconds unplugged each time), or hold its BOOT button for 3 seconds.',
          )}
        </p>
      ) : (
        <ul className="hotspot-list">
          {hotspots.map((h) => (
            <li key={h.ssid}>
              <label className={`hotspot${target?.ssid === h.ssid ? ' on' : ''}`}>
                <input type="radio" name="scale-hotspot" checked={target?.ssid === h.ssid} onChange={() => setPicked(h.ssid)} />
                <Icon name="wifi" size={16} />
                <span className="grow">
                  <strong>{h.ssid}</strong>
                </span>
                <span className="small muted num">{h.signal}%</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {target && (
        <>
          {info.wifi.goesOffline && (
            <p className="hint">
              {t("The hub leaves your network for a minute to set it up: this page reconnects by itself when it's back.")}
            </p>
          )}
          <WifiForm
            key={target.ssid}
            info={info}
            label={t('Set it up')}
            onStart={(w) => onStart({ via: 'wifi', hotspot: target.ssid, ...w })}
          />
        </>
      )}
    </Section>
  );
}

function AddressSection({ onStart }: { onStart: (i: ScaleSetupInput) => Promise<void> }) {
  const idAddress = useId();
  const [address, setAddress] = useState('');
  return (
    <Section title={t('By its address')} icon="hash">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          const a = address
            .trim()
            .replace(/^https?:\/\//i, '')
            .replace(/\/+$/, '');
          if (a) void onStart({ via: 'lan', address: a, name: '' });
        }}
      >
        <label className="field grow" htmlFor={idAddress}>
          <span className="sr-only">{t('Its address')}</span>
          <input
            id={idAddress}
            className="input"
            placeholder="192.168.1.57"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            maxLength={260}
          />
        </label>
        <button type="submit" className="btn" disabled={!address.trim()}>
          {t('Add')}
        </button>
      </form>
    </Section>
  );
}

/** The network the scale is to join, and its name. */
function WifiForm({
  info,
  label,
  onStart,
}: {
  info: ScalesInfo;
  label: string;
  onStart: (w: { ssid: string; password: string; name: string }) => Promise<void>;
}) {
  const ids = { ssid: useId(), password: useId(), name: useId() };
  const hubSsid = info.wifi.ssid;
  const [ssid, setSsid] = useState(hubSsid ?? '');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const hubsOwn = ssid !== '' && ssid === hubSsid;
  return (
    <form
      className="stack device-setup-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!ssid.trim() || busy) return;
        setBusy(true);
        await onStart({ ssid: ssid.trim(), password, name: name.trim() });
        setBusy(false);
      }}
    >
      <div className="form-grid">
        <label className="field" htmlFor={ids.ssid}>
          <span>{t('Wi-Fi for the scale')}</span>
          <input id={ids.ssid} className="input" maxLength={32} value={ssid} onChange={(e) => setSsid(e.target.value)} required />
        </label>
        <label className="field" htmlFor={ids.password}>
          <span>{t('Wi-Fi password')}</span>
          <input
            id={ids.password}
            className="input"
            type="password"
            autoComplete="off"
            maxLength={64}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <label className="field" htmlFor={ids.name}>
          <span>{t('Name (optional)')}</span>
          <input
            id={ids.name}
            className="input"
            maxLength={31}
            placeholder="Keezer"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      </div>
      <p className="hint">
        {hubsOwn && info.wifi.knowsPassword ? `${t('Leave the password empty to use the one the hub has.')} ` : ''}
        {t('Scales only use 2.4 GHz Wi-Fi, and the network has to reach this hub: guest and IoT networks often can’t.')}
      </p>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="submit" className="btn primary" disabled={!ssid.trim() || busy}>
          {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="zap" size={16} />} {label}
        </button>
      </div>
    </form>
  );
}

type Mark = 'done' | 'on' | 'failed' | 'todo';

function marks(p: ScaleSetupProgress): { step: ScaleSetupStep; mark: Mark }[] {
  const skipped = p.skipped ?? [];
  const steps = SCALE_SETUP_STEPS[p.via].filter(
    (s) => !skipped.includes(s) && (s !== 'button' || p.steps.some((x) => x.step === 'button')),
  );
  const at = steps.indexOf(p.step);
  return steps
    .filter((s) => s !== 'done')
    .map((step, i) => ({
      step,
      mark: i < at || p.state === 'done' ? 'done' : i === at ? (p.state === 'failed' ? 'failed' : 'on') : 'todo',
    }));
}

function ScaleSetupProgressPanel({
  progress,
  onDismiss,
  onAdded,
  onPick,
}: {
  progress: ScaleSetupProgress;
  onDismiss: () => void;
  onAdded: () => void;
  /** Sets the board up again as the board picked (when the hub couldn't tell which it is). */
  onPick?: (model: string) => void;
}) {
  const { scales, connection } = useLive();
  const now = useNow(1000);
  const running = progress.state === 'running';
  const board = progress.boardId ? scales.find((s) => s.id === progress.boardId) : undefined;
  const elapsed = (running ? now : progress.updatedAt) - progress.startedAt;
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (!running) heading.current?.focus();
  }, [running]);
  const first = board?.platforms.find((p) => p.pillId)?.pillId;

  return (
    <section className={`panel device-progress ${progress.state}`} aria-live="polite">
      <h4 ref={heading} tabIndex={-1}>
        <Icon name={progress.state === 'done' ? 'circleCheck' : progress.state === 'failed' ? 'alert' : 'scale'} />{' '}
        {progress.state === 'failed'
          ? t("Setting up the scale didn't work")
          : progress.state === 'done'
            ? t('{name} is added', { name: board?.name ?? 'RogueBrew Scale' })
            : t('Setting up {name}', { name: progress.target })}
        <span className="small muted num" aria-hidden="true">
          {' '}
          · {duration(Math.max(0, elapsed))}
        </span>
      </h4>

      {running && connection !== 'open' && (
        <div className="notice warning">
          <Icon name="wifiOff" />
          <p>{t("The hub is away talking to the scale. This page reconnects by itself when it's back.")}</p>
        </div>
      )}

      <ol className="device-progress-steps">
        {marks(progress).map(({ step, mark }) => (
          <li key={step} className={mark} aria-current={mark === 'on' ? 'step' : undefined}>
            <span className="mark">
              {mark === 'done' ? (
                <Icon name="check" size={14} />
              ) : mark === 'failed' ? (
                <Icon name="x" size={14} />
              ) : mark === 'on' ? (
                <span className="spinner" aria-hidden="true" />
              ) : null}
            </span>
            {t(SCALE_STEP_LABELS[step])}
            {mark === 'on' && step === 'install' && progress.percent !== null && (
              <span className="small muted num"> {progress.percent}%</span>
            )}
          </li>
        ))}
      </ol>

      {running && progress.step === 'button' && (
        <div className="notice warning">
          <Icon name="info" />
          <div className="grow">
            <p>
              <strong>
                {progress.confirm?.includes('power')
                  ? t('Unplug the scale and plug it back in, or press its BOOT button briefly.')
                  : t('Press the BOOT button on the scale, briefly.')}
              </strong>{' '}
              {t(
                'Another hub (or an admin password) has it: this shows the hub you have it in your hands. Its light blinks while it waits, for 2 minutes.',
              )}
            </p>
            {progress.detail === 'scale-away' && (
              <p className="small">{t('The scale is off the network for now. The hub keeps waiting for it to come back.')}</p>
            )}
          </div>
        </div>
      )}
      {running && progress.detail === 'press-reset' && (
        <div className="notice warning">
          <Icon name="info" />
          <p>
            {t(
              "Press the board's RESET button (or unplug it and plug it back in): a board put in its boot loader by hand stays there until it's reset.",
            )}
          </p>
        </div>
      )}

      {progress.state === 'failed' && progress.error && (
        <div className="notice danger" role="alert">
          <Icon name="alert" />
          <div className="grow">
            <p>
              <strong>{t(SCALE_SETUP_ERRORS[progress.error])}</strong>
            </p>
            {progress.detail && progress.error !== 'choose-board' && <p className="small">{progress.detail}</p>}
            {progress.error === 'choose-board' && onPick && progress.boards && (
              <div className="row">
                {progress.boards.map((b) => (
                  <button key={b.model} type="button" className="btn small" onClick={() => onPick(b.model)}>
                    <Icon name="zap" size={14} /> {t('Set it up as {name}', { name: b.name })}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {!running && !progress.hubBack && (
        <div className="notice danger" role="alert">
          <Icon name="wifiOff" />
          <p>{t("The hub had trouble getting back on its network. If it's unreachable, restart it.")}</p>
        </div>
      )}

      {!running && (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          {progress.state === 'done' && first ? (
            <a className="btn primary" href={href.pill(first)} onClick={onAdded}>
              {t('Set up what it weighs')}
            </a>
          ) : (
            <button type="button" className="btn" onClick={onDismiss}>
              {progress.state === 'failed' ? t('Try again') : t('Add another')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
