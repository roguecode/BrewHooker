import { useCallback, useEffect, useRef, useState } from 'react';
import type { HardwareInfo, HubAddress, HubStatus, LogEntry, LogLevel } from '@rapthooker/shared';
import { errorText, http } from '../../api';
import { useLive } from '../../live';
import { intlLocale } from '../../format';
import { t, tk } from '../../i18n';
import { Trans } from '../../i18n/Trans';
import { Icon } from '../../components/Icon';
import { Confirm, Switch } from '../../components/ui';
import { copyText } from './copy';
import './SystemSection.css';

type Address = HubAddress & { qrSvg: string };

const ISSUES_URL = 'https://github.com/roguecode/BrewHooker/issues';

/** The hub as a machine: its addresses with QR codes, the log viewer, restarting (the hub or its computer), powering off and the diagnostics bundle. */
export function SystemSection() {
  const { isOwner } = useLive();
  return (
    <>
      <AddressesPanel />
      {isOwner && <LogsPanel />}
      {isOwner && <MaintenancePanel />}
    </>
  );
}

const ADDRESS_INFO: Record<HubAddress['kind'], { title: string; hint: string }> = {
  lan: {
    title: tk('On your network'),
    hint: tk('Works on any device on the same network. It can change unless your router always gives the hub the same address.'),
  },
  mdns: {
    title: tk('By name'),
    hint: tk("Easy to remember. Most computers and iPhones find .local names; some Android phones can't."),
  },
  tailscale: {
    title: tk('Tailscale (HTTPS)'),
    hint: tk('Works anywhere your device is signed in to Tailscale, and is needed for notifications and installing the app.'),
  },
};

function AddressesPanel() {
  const { isOwner, toast } = useLive();
  const [addresses, setAddresses] = useState<Address[] | null>(null);
  useEffect(() => {
    let live = true;
    http.get<Address[]>('/api/system/addresses').then(
      (list) => live && setAddresses(list),
      () => live && setAddresses([]),
    );
    return () => {
      live = false;
    };
  }, [isOwner]);
  if (!addresses?.length) return null;

  const copy = async (url: string) => {
    const ok = await copyText(url);
    toast(ok ? { tone: 'success', title: t('Address copied') } : { tone: 'error', title: t("Couldn't copy"), body: url });
  };
  const here = window.location.origin;

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>
            <Icon name="external" /> {t('Open on another device')}
          </h2>
          <p>{t("Point your phone's camera at a code, or copy an address.")}</p>
        </div>
      </div>
      <div className="sys-addresses">
        {addresses.map((a) => (
          <div key={a.url} className="sys-address">
            <div className="sys-qr">
              <img src={`data:image/svg+xml;utf8,${encodeURIComponent(a.qrSvg)}`} alt={t('QR code for {url}', { url: a.url })} />
            </div>
            <div className="row">
              <strong className="spacer">{t(ADDRESS_INFO[a.kind].title)}</strong>
              {new URL(a.url).origin === here && <span className="chip success">{t("You're here")}</span>}
            </div>
            <div className="row sys-url-row">
              <a className="sys-url spacer" href={a.url}>
                {a.url}
              </a>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => void copy(a.url)}
                aria-label={t('Copy {url}', { url: a.url })}
              >
                <Icon name="copy" size={14} /> {t('Copy')}
              </button>
            </div>
            <p className="hint">{t(ADDRESS_INFO[a.kind].hint)}</p>
          </div>
        ))}
      </div>
      {!isOwner && <p className="hint">{t("The owner also sees the hub's Tailscale address here, if it has one.")}</p>}
    </section>
  );
}

const LEVELS: { level: LogLevel; label: string }[] = [
  { level: 'debug', label: tk('All') },
  { level: 'info', label: tk('Info') },
  { level: 'warn', label: tk('Warnings') },
  { level: 'error', label: tk('Errors') },
];

const LEVEL_CHIP: Record<LogLevel, string> = { debug: 'chip', info: 'chip', warn: 'chip warning', error: 'chip danger' };

function logTime(at: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString(intlLocale(), { day: 'numeric', month: 'short' })} ${time}`;
}

function prettyDetail(detail: string): string {
  try {
    return JSON.stringify(JSON.parse(detail), null, 2);
  } catch {
    return detail;
  }
}

const logLine = (e: LogEntry) =>
  `${new Date(e.at).toISOString()} ${e.level.toUpperCase().padEnd(5)} ${e.svc ? `[${e.svc}] ` : ''}${e.msg}${e.detail ? ` ${e.detail}` : ''}`;

function LogsPanel() {
  const { toast } = useLive();
  const [level, setLevel] = useState<LogLevel>('info');
  const [auto, setAuto] = useState(false);
  const [entries, setEntries] = useState<LogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(() => new Set());

  const load = useCallback(() => {
    http.get<LogEntry[]>(`/api/system/logs?level=${level}&limit=200`).then(
      (list) => {
        setEntries(list);
        setError(null);
      },
      (err: unknown) => setError(errorText(err)),
    );
  }, [level]);

  useEffect(() => {
    load();
    if (!auto) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [load, auto]);

  const newestFirst = entries ? [...entries].reverse() : [];
  const seen = new Map<string, number>();
  const keys = newestFirst.map((e) => {
    const base = `${e.at}:${e.level}:${e.msg}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return `${base}:${n}`;
  });
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const copyAll = async () => {
    const ok = await copyText((entries ?? []).map(logLine).join('\n'));
    toast(ok ? { tone: 'success', title: t('Log copied') } : { tone: 'error', title: t("Couldn't copy the log") });
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>
            <Icon name="list" /> {t('Logs')}
          </h2>
          <p>{t('What the hub has been doing lately, newest first. Click a line with more detail to open it.')}</p>
        </div>
        <div className="row">
          <button type="button" className="btn small ghost" onClick={load}>
            <Icon name="refresh" size={14} /> {t('Refresh')}
          </button>
          <button type="button" className="btn small ghost" onClick={() => void copyAll()} disabled={!entries?.length}>
            <Icon name="copy" size={14} /> {t('Copy')}
          </button>
        </div>
      </div>
      <div className="row sys-log-tools">
        <div className="segmented" role="group" aria-label={t('Show')}>
          {LEVELS.map((l) => (
            <button key={l.level} type="button" className={level === l.level ? 'on' : ''} onClick={() => setLevel(l.level)}>
              {t(l.label)}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <label className="row small muted">
          <Switch on={auto} onChange={setAuto} label={t('Refresh every 5 seconds')} /> {t('Auto-refresh')}
        </label>
      </div>
      {error && <p className="field-error">{error}</p>}
      <div className="sys-logs">
        {entries && !newestFirst.length && <p className="muted sys-log-empty">{t('Nothing logged at this level yet.')}</p>}
        {newestFirst.map((e, i) => {
          const key = keys[i]!;
          const expanded = open.has(key);
          const line = (
            <>
              <span className="t">{logTime(e.at)}</span>
              <span className={LEVEL_CHIP[e.level]}>{e.level}</span>
              {e.svc && <span className="svc">{e.svc}</span>}
              <span className="msg">{e.msg}</span>
            </>
          );
          return e.detail ? (
            <div key={key} className={`sys-log has-detail${expanded ? ' open' : ''}`}>
              <button type="button" className="sys-log-line" aria-expanded={expanded} onClick={() => toggle(key)}>
                {line}
              </button>
              {expanded && <pre>{prettyDetail(e.detail)}</pre>}
            </div>
          ) : (
            <div key={key} className="sys-log">
              <div className="sys-log-line">{line}</div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

type Phase = 'idle' | 'restarting' | 'stopped' | 'rebooting' | 'off';

/** A computer that's powering off or rebooting has stopped answering by now. */
const STOPS_WITHIN_MS = 60_000;
/** And one that's rebooting is back by now, even an old Pi. */
const REBOOTS_WITHIN_MS = 5 * 60_000;

function MaintenancePanel() {
  const { toast } = useLive();
  const [confirming, setConfirming] = useState<'restart' | 'reboot' | 'power-off' | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [machine, setMachine] = useState<HardwareInfo | null>(null);
  const busy = phase === 'restarting' || phase === 'rebooting' || phase === 'off';
  const pi = machine?.platform === 'raspberry-pi';
  /** The page has been left: stop waiting for the hub. */
  const left = useRef(false);

  useEffect(() => {
    left.current = false;
    http.get<HardwareInfo>('/api/system/hardware').then(
      (h) => !left.current && setMachine(h),
      () => undefined,
    );
    return () => {
      left.current = true;
    };
  }, []);

  /** When the hub last started, to tell when it has started again; null if it doesn't say. */
  const startedAt = () =>
    http.get<HubStatus>('/api/status').then(
      (s) => s.startedAt,
      () => null,
    );

  /**
   * Waits for the hub to have started again since `before`, looking every 2 seconds, until `check` says to stop. One look
   * at a time: asking a computer that's off takes a while to fail.
   */
  const waitForStart = async (before: number | null, check: (ms: number, answering: boolean) => boolean) => {
    const from = Date.now();
    for (;;) {
      await new Promise((resolve) => window.setTimeout(resolve, 2000));
      if (left.current) return;
      const at = await startedAt();
      if (left.current) return;
      const back = at !== null && at !== before;
      if (!back && check(Date.now() - from, at !== null)) continue;
      setPhase('idle');
      if (back) toast({ tone: 'success', title: t('BrewHooker is back') });
      return;
    }
  };

  const powerOff = async () => {
    const before = await startedAt();
    try {
      await http.post('/api/system/power-off');
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't power off"), body: errorText(err) });
      return;
    }
    setPhase('off');
    void waitForStart(before, (ms, answering) => {
      // It stops within half a minute; then this page waits for as long as it's off.
      if (!answering || ms < STOPS_WITHIN_MS) return true;
      toast({ tone: 'error', title: t("Couldn't power off"), body: t('The hub is still running.') });
      return false;
    });
  };

  const reboot = async () => {
    const before = await startedAt();
    try {
      await http.post('/api/system/reboot');
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't restart"), body: errorText(err) });
      return;
    }
    setPhase('rebooting');
    void waitForStart(before, (ms, answering) => {
      if (answering && ms >= STOPS_WITHIN_MS) {
        toast({ tone: 'error', title: t("Couldn't restart"), body: t('The hub is still running.') });
        return false;
      }
      if (ms <= REBOOTS_WITHIN_MS) return true;
      toast({ tone: 'warning', title: t("The hub hasn't come back yet"), body: t('Give it a minute, then reload the page.') });
      return false;
    });
  };

  const restart = async () => {
    const before = await startedAt();
    let supervised: boolean;
    try {
      supervised = (await http.post<{ supervised: boolean }>('/api/system/restart')).supervised;
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't restart"), body: errorText(err) });
      return;
    }
    if (!supervised) {
      setPhase('stopped');
      toast({ tone: 'warning', title: t('BrewHooker has stopped'), body: t("It doesn't restart by itself here: start it again.") });
      return;
    }
    setPhase('restarting');
    void waitForStart(before, (ms) => {
      if (ms <= 120_000) return true;
      toast({ tone: 'warning', title: t("The hub hasn't come back yet"), body: t('Give it a minute, then reload the page.') });
      return false;
    });
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>
            <Icon name="cpu" /> {t('Restart and diagnostics')}
          </h2>
          <p>{t("For when something seems stuck, or you'd like help with a problem.")}</p>
        </div>
      </div>
      <div className="sys-action">
        <div className="grow">
          <h3>{t('Restart the hub')}</h3>
          <p>{t('Starts BrewHooker again. Recording pauses for a few seconds; your data and brews carry on.')}</p>
          {phase === 'restarting' && <p className="sys-status">{t('Restarting… this page reconnects by itself.')}</p>}
          {phase === 'stopped' && <p className="sys-status">{t('Stopped. Start it again, then reload this page.')}</p>}
        </div>
        <button type="button" className="btn" disabled={busy} onClick={() => setConfirming('restart')}>
          <Icon name="refresh" size={16} /> {phase === 'restarting' ? t('Restarting…') : t('Restart')}
        </button>
      </div>
      {machine?.canPowerOff && (
        <div className="sys-action">
          <div className="grow">
            <h3>{pi ? t('Restart the Pi') : t('Restart the computer')}</h3>
            <p>{t('Restarts the whole computer, not just BrewHooker. Worth a try if its Bluetooth or Wi-Fi is stuck.')}</p>
            {phase === 'rebooting' && (
              <p className="sys-status">{t('Restarting. This takes a minute or two, and this page reconnects by itself.')}</p>
            )}
          </div>
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirming('reboot')}>
            <Icon name="refresh" size={16} /> {pi ? t('Restart the Pi') : t('Restart the computer')}
          </button>
        </div>
      )}
      {machine?.canPowerOff && (
        <div className="sys-action">
          <div className="grow">
            <h3>{t('Power off')}</h3>
            <p>{t('Shuts down the computer BrewHooker runs on, so you can unplug or move it safely.')}</p>
            {phase === 'off' && (
              <p className="sys-status">
                {t(
                  'Powering off. Wait half a minute before you unplug it (on a Raspberry Pi, until the green light stops blinking). Plug it back in to start it again.',
                )}
              </p>
            )}
          </div>
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirming('power-off')}>
            <Icon name="power" size={16} /> {phase === 'off' ? t('Powering off…') : t('Power off')}
          </button>
        </div>
      )}
      <div className="sys-action">
        <div className="grow">
          <h3>{t('Download diagnostics')}</h3>
          <p>
            <Trans
              text={t(
                "A file to attach to a {link}: the hub's status and settings, Bluetooth details, the last 500 log lines and the last 200 Bluetooth broadcasts heard.",
              )}
              values={{
                link: (
                  <a href={ISSUES_URL} target="_blank" rel="noreferrer">
                    {t('GitHub issue')}
                  </a>
                ),
              }}
            />{' '}
            {t(
              "Bluetooth and IP addresses, names, web addresses, tokens and passwords are taken out, so it's safe to share, but have a quick look through it first.",
            )}
          </p>
        </div>
        <a className="btn" href="/api/system/diagnostics" download>
          <Icon name="download" size={16} /> {t('Download')}
        </a>
      </div>
      {confirming === 'restart' && (
        <Confirm
          title={t('Restart the hub?')}
          body={t(
            'Recording pauses for a few seconds while BrewHooker starts again (a reading sent just then may be missed). Your data and running brews are kept.',
          )}
          confirm={t('Restart')}
          onConfirm={restart}
          onClose={() => setConfirming(null)}
        />
      )}
      {confirming === 'reboot' && (
        <Confirm
          title={pi ? t('Restart the Pi?') : t('Restart the computer?')}
          body={t('Nothing is recorded for a minute or two while it starts again. Your data and running brews are kept.')}
          confirm={t('Restart')}
          onConfirm={reboot}
          onClose={() => setConfirming(null)}
        />
      )}
      {confirming === 'power-off' && (
        <Confirm
          title={t('Power off the hub?')}
          body={t(
            "Nothing is recorded while it's off, and you can't switch it on from here: unplug it and plug it back in. Your data is kept and running brews carry on once it's back.",
          )}
          confirm={t('Power off')}
          onConfirm={powerOff}
          onClose={() => setConfirming(null)}
        />
      )}
    </section>
  );
}
