import { useMemo, useState, type FormEvent } from 'react';
import {
  decryptRaptB1,
  DEMO_CONTROLLER_PAGE_SOURCE,
  DEMO_PRESSURE_PAGE_SOURCE,
  extractRaptThings,
  measuresGravity,
  RAPT_THING_BOOKMARKLET,
  RAPT_THING_CONSOLE_SNIPPET,
  raptControllerKindFrom,
  thingNameFits,
  type NearbyPill,
  type RaptEncryptedKind,
} from '@rapthooker/shared';
import { api, errorText } from '../../api';
import { useDemoMode } from '../../demo';
import { useLive } from '../../live';
import { useUnits } from '../../units';
import { href, navigate } from '../../router';
import { signalQuality, timeAgo, useNow } from '../../format';
import { t, tk } from '../../i18n';
import { Trans } from '../../i18n/Trans';
import { Icon } from '../../components/Icon';
import { NoThingName } from '../../components/NoThingName';
import { copyText } from '../settings/copy';
import { ScaleRelayHint } from './ScaleRelayHint';
import { DeviceIntro } from './DeviceArt';

const RAPT_PORTAL = 'https://brew.rapt.io';

export type RaptControllerKind = RaptEncryptedKind;

interface EvaluatedNearby {
  nearby: NearbyPill;
  /** It's the pasted device, by its thingName or its MAC. */
  matched: boolean;
  /** Whether the thingName decrypts what it sends (see thingNameFits()). */
  fits: boolean | null;
  temperatureC: number | null;
  /** kPa, for a Pressure Controller. */
  pressureKpa: number | null;
}

/** What the panel calls each kind (KegLand's names, marked with tk: show them with t()). */
const NAMES: Record<RaptControllerKind, string> = {
  'temp-controller': tk('RAPT Temperature Controller'),
  'ferm-chamber': tk('RAPT Fermentation Chamber'),
  'pressure-controller': tk('RAPT Pressure Controller'),
};

/**
 * Adding a RAPT Temperature Controller, RAPT Fermentation Chamber or RAPT Pressure Controller: the hub hears its
 * encrypted `PT B1` Bluetooth broadcasts, and the owner pastes the device's `brew.rapt.io` page source (or `thingName`)
 * so the browser can pull out the key, check it against what's heard nearby, and tell which of them it is.
 */
export function RaptControllerPanel({ kind, onAdded }: { kind: RaptControllerKind; onAdded: () => void }) {
  const { nearby, pills, ble, isOwner, toast, upsertPill } = useLive();
  const demo = useDemoMode();
  const u = useUnits();
  const now = useNow(10_000);
  const [paste, setPaste] = useState('');
  const [customName, setCustomName] = useState<string | null>(null);
  const [chosenAddress, setChosenAddress] = useState<string | null>(null);
  const [probeOnly, setProbeOnly] = useState(false);
  const [chosenPillId, setChosenPillId] = useState<string | null>(null);
  const [customChamberIds, setCustomChamberIds] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);

  const b1Nearby = useMemo(() => nearby.filter((n) => Boolean(n.b1Hex)), [nearby]);
  const chamberCandidates = useMemo(() => pills.filter((p) => !p.archived && measuresGravity(p.kind)), [pills]);
  const hydrometerPills = useMemo(() => pills.filter((p) => !p.archived && p.kind === 'pill'), [pills]);
  const candidates = useMemo(() => (paste.trim() ? extractRaptThings(paste) : []), [paste]);

  // Pick the candidate that decrypts a nearby B1 broadcast (or matches its MAC), otherwise the primary candidate.
  const active = useMemo(() => {
    if (candidates.length === 0) return null;
    for (const c of candidates) {
      for (const n of b1Nearby) {
        const dec = n.b1Hex ? decryptRaptB1(n.b1Hex, c.thingName) : null;
        if (dec?.validHexFormat || (c.mac && c.mac === n.raptId)) return c;
      }
    }
    return candidates[0]!;
  }, [candidates, b1Nearby]);

  const detectedKind: RaptControllerKind = useMemo(
    () => (active ? (raptControllerKindFrom(active.thingName, active.deviceType) ?? kind) : kind),
    [active, kind],
  );
  const pressure = detectedKind === 'pressure-controller';

  const evaluated: EvaluatedNearby[] = useMemo(
    () =>
      b1Nearby.map((n) => {
        if (!active || !n.b1Hex) return { nearby: n, matched: false, fits: null, temperatureC: null, pressureKpa: null };
        const dec = decryptRaptB1(n.b1Hex, active.thingName);
        const fits = dec && thingNameFits(dec);
        const matched = Boolean(fits || (active.mac && active.mac === n.raptId));
        return pressure
          ? { nearby: n, matched, fits, temperatureC: dec?.gasTemperatureC ?? null, pressureKpa: dec?.pressureKpa ?? null }
          : { nearby: n, matched, fits, temperatureC: dec?.validControllerFormat ? dec.temperatureC : null, pressureKpa: null };
      }),
    [b1Nearby, active, pressure],
  );

  const matchedEntry = evaluated.find((e) => e.matched) ?? null;
  const selectedAddress =
    matchedEntry?.nearby.address ??
    (chosenAddress && b1Nearby.some((n) => n.address === chosenAddress) ? chosenAddress : (b1Nearby[0]?.address ?? null));
  const selectedEntry = evaluated.find((e) => e.nearby.address === selectedAddress) ?? null;

  // Auto-match a paired Pill on this hub from controlDeviceMacAddress in the pasted page data.
  const autoLinkedPill = useMemo(() => {
    const mac = active?.controlDeviceMac;
    if (!mac) return null;
    return hydrometerPills.find((p) => p.raptId.toUpperCase() === mac || p.address.toUpperCase() === mac) ?? null;
  }, [active, hydrometerPills]);

  const linkedPillId = chosenPillId ?? autoLinkedPill?.id ?? hydrometerPills[0]?.id ?? null;
  const chamberPillIds = useMemo(() => customChamberIds ?? (autoLinkedPill ? [autoLinkedPill.id] : []), [customChamberIds, autoLinkedPill]);
  const toggleChamberPill = (id: string) => {
    setCustomChamberIds((prev) => {
      const cur = prev ?? (autoLinkedPill ? [autoLinkedPill.id] : []);
      return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    });
  };
  const shownName = customName ?? active?.name ?? '';
  const bluetoothDown = ble && (ble.state === 'error' || ble.state === 'unavailable');

  const copy = async (text: string) => {
    const ok = await copyText(text);
    toast(ok ? { tone: 'success', title: t('Copied') } : { tone: 'error', title: t("Couldn't copy"), body: text });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!active || !selectedAddress) return;
    setBusy(true);
    try {
      const finalChamberIds =
        probeOnly && linkedPillId && !chamberPillIds.includes(linkedPillId) ? [...chamberPillIds, linkedPillId] : chamberPillIds;
      const added = await api.adopt(
        selectedAddress,
        shownName.trim() || undefined,
        pressure
          ? { kind: detectedKind, thingName: active.thingName }
          : {
              kind: detectedKind,
              thingName: active.thingName,
              probeOnly: probeOnly && Boolean(linkedPillId),
              linkedPillId: probeOnly ? linkedPillId : null,
              chamberPillIds: finalChamberIds,
            },
      );
      upsertPill(added);
      toast({ tone: 'success', title: t('{name} added', { name: added.name }), body: t('Recording has started.') });
      onAdded();
      navigate(href.pill(added.id));
    } catch (err) {
      toast({
        tone: 'error',
        title:
          detectedKind === 'ferm-chamber'
            ? t("Couldn't add the Fermentation Chamber")
            : pressure
              ? t("Couldn't add the Pressure Controller")
              : t("Couldn't add the Temperature Controller"),
        body: errorText(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const intro =
    kind === 'ferm-chamber'
      ? t(
          "KegLand's fermentation fridge. On recent firmware it broadcasts its temperature over Bluetooth, encrypted with its thingName from brew.rapt.io.",
        )
      : kind === 'pressure-controller'
        ? t(
            "KegLand's digital spunding valve and regulator. It broadcasts its pressure over Bluetooth, encrypted with its thingName from brew.rapt.io.",
          )
        : t(
            "KegLand's temperature controller. On recent firmware it broadcasts its temperature over Bluetooth, encrypted with its thingName from brew.rapt.io.",
          );

  return (
    <div className="stack">
      <DeviceIntro icon={kind === 'ferm-chamber' ? 'chamber' : kind === 'pressure-controller' ? 'gauge' : 'controller'} name={NAMES[kind]}>
        {intro}
      </DeviceIntro>

      <ol className="device-steps">
        <li>{t('Switch it on within range of this hub (or a Bluetooth relay), with Bluetooth enabled and registered in the RAPT app.')}</li>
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
        <li>{t('Right-click the page, choose View page source (Ctrl+U, or ⌥⌘U on a Mac), select all, copy and paste it below:')}</li>
      </ol>

      {bluetoothDown && (
        <div className="notice danger">
          <Icon name="alert" />
          <p>
            <strong>{t("Bluetooth isn't working.")}</strong> {ble.error ?? ''}
          </p>
        </div>
      )}
      {ble?.state === 'off' && (
        <div className="notice warning">
          <Icon name="bluetooth" />
          <p>
            <strong>{t('Bluetooth is switched off on this hub.')}</strong>{' '}
            {t("It only hears these through a relay while it's off (see Settings → Hub).")}
          </p>
        </div>
      )}

      {!isOwner ? (
        <a className="btn" href="#/settings">
          <Icon name="lock" /> {t('Sign in to add it')}
        </a>
      ) : (
        <form className="stack" onSubmit={(e) => void submit(e)}>
          <label className="field">
            <span>{t('Page source (or thingName) from brew.rapt.io')}</span>
            <textarea
              className="input"
              style={{ fontFamily: 'var(--mono)', fontSize: '0.82rem' }}
              rows={3}
              aria-label={t('Page source (or thingName) from brew.rapt.io')}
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
            <span className="hint">{t('Checked in this browser — only the extracted thingName is saved on your hub.')}</span>
          </label>
          {demo && !paste && (
            <div>
              <button
                type="button"
                className="btn small"
                onClick={() => setPaste(kind === 'pressure-controller' ? DEMO_PRESSURE_PAGE_SOURCE : DEMO_CONTROLLER_PAGE_SOURCE)}
              >
                <Icon name="flask" size={14} /> {t('Use sample brew.rapt.io page')}
              </button>
            </div>
          )}

          {paste.trim() !== '' && !active && (
            <div className="notice warning">
              <Icon name="alert" />
              <p>
                <NoThingName text={paste} />
              </p>
            </div>
          )}

          {active && (
            <div className="panel" style={{ padding: '0.85rem 1rem' }}>
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <strong>{t(NAMES[detectedKind])}</strong>
                  {active.mac && <span className="muted small num"> · {active.mac}</span>}
                </div>
                {matchedEntry && matchedEntry.fits !== false ? (
                  <span className="chip success">
                    {matchedEntry.pressureKpa !== null
                      ? t('Matches {address} ({pressure})', {
                          address: matchedEntry.nearby.raptId,
                          pressure: u.pressureText(matchedEntry.pressureKpa),
                        })
                      : matchedEntry.temperatureC !== null
                        ? t('Matches {address} ({temp})', {
                            address: matchedEntry.nearby.raptId,
                            temp: u.tempText(matchedEntry.temperatureC),
                          })
                        : t('Matches {address}', { address: matchedEntry.nearby.raptId })}
                  </span>
                ) : (
                  <span className="chip">{t('Key extracted')}</span>
                )}
              </div>

              {b1Nearby.length === 0 ? (
                <>
                  <div className="device-listening" style={{ marginTop: '0.75rem' }}>
                    <span className="radar-dot" aria-hidden="true" />
                    <p>
                      <strong>{t('Waiting to hear its Bluetooth broadcast…')}</strong>
                      <br />
                      <span className="small muted">
                        {t('Keep it powered on within range of this hub (or a relay) on firmware 2.0 or newer.')}
                      </span>
                    </p>
                  </div>
                  <ScaleRelayHint />
                </>
              ) : (
                <>
                  {!matchedEntry && b1Nearby.length > 1 && (
                    <label className="field" style={{ marginTop: '0.75rem' }}>
                      <span>{t('Encrypted RAPT device heard nearby')}</span>
                      <select className="input" value={selectedAddress ?? ''} onChange={(e) => setChosenAddress(e.target.value)}>
                        {evaluated.map(({ nearby: n }) => {
                          const sig = signalQuality(n.rssi);
                          return (
                            <option key={n.address} value={n.address}>
                              {n.raptId}
                              {sig ? ` · ${sig.label} (${sig.rssi} dBm)` : ''} · {timeAgo(n.lastHeardAt, now)}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                  )}

                  {selectedEntry && !matchedEntry && (
                    <p className="hint" style={{ marginTop: '0.5rem' }}>
                      {t('Using {address} heard {ago}.', {
                        address: selectedEntry.nearby.raptId,
                        ago: timeAgo(selectedEntry.nearby.lastHeardAt, now),
                      })}
                    </p>
                  )}

                  {selectedEntry?.fits === false && (
                    <div className="notice warning" role="status" style={{ marginTop: '0.75rem' }}>
                      <Icon name="alert" />
                      <p>
                        <strong>{t("This thingName doesn't fit the device.")}</strong>{' '}
                        {t(
                          "The hub won't be able to read what it sends. Open the device's own page on brew.rapt.io (not a Pill's) and copy its page source again.",
                        )}
                      </p>
                    </div>
                  )}

                  <label className="field" style={{ marginTop: '0.75rem' }}>
                    <span>{t('Name')}</span>
                    <input
                      className="input"
                      maxLength={60}
                      placeholder={
                        detectedKind === 'ferm-chamber'
                          ? t('Fermentation Chamber')
                          : pressure
                            ? t('Pressure Controller')
                            : t('Temperature Controller')
                      }
                      value={shownName}
                      onChange={(e) => setCustomName(e.target.value)}
                    />
                  </label>

                  {!pressure && chamberCandidates.length > 0 && (
                    <div className="field" style={{ marginTop: '0.75rem' }}>
                      <span>{t('Pills in this fridge / chamber')}</span>
                      <div className="chips">
                        {chamberCandidates.map((p) => {
                          const on = chamberPillIds.includes(p.id);
                          return (
                            <button
                              key={p.id}
                              type="button"
                              className={`chip${on ? ' on' : ''}`}
                              aria-pressed={on}
                              onClick={() => toggleChamberPill(p.id)}
                            >
                              <span className="swatch" style={{ background: p.color }} /> {p.name}
                              {p.brew ? ` (${p.brew.name})` : ''}
                            </button>
                          );
                        })}
                      </div>
                      <span className="hint">{t('Their gravity and wort temperature appear together on this controller’s chart.')}</span>
                    </div>
                  )}

                  {!pressure && hydrometerPills.length > 0 && (
                    <div className="stack" style={{ marginTop: '0.75rem', gap: '0.45rem' }}>
                      <label className="row" style={{ gap: '0.5rem', cursor: 'pointer' }}>
                        <input type="checkbox" checked={probeOnly} onChange={(e) => setProbeOnly(e.target.checked)} />
                        <span>{t('Built-in probe only (paired with a Pill)')}</span>
                      </label>
                      <span className="hint">
                        {t(
                          "When a Pill is set as its sensor in RAPT, it broadcasts the Pill's temperature except briefly during each Pill transmission. Tick this to record only those built-in probe readings.",
                        )}
                      </span>
                      {probeOnly && (
                        <label className="field">
                          <span>{t('Paired Pill on this hub')}</span>
                          <select className="input" value={linkedPillId ?? ''} onChange={(e) => setChosenPillId(e.target.value)}>
                            {hydrometerPills.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name} ({p.raptId})
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                  )}

                  <div className="row" style={{ marginTop: '0.85rem' }}>
                    <button type="submit" className="btn primary" disabled={busy || !selectedAddress}>
                      <Icon name="plus" />{' '}
                      {detectedKind === 'ferm-chamber'
                        ? t('Add Fermentation Chamber')
                        : pressure
                          ? t('Add Pressure Controller')
                          : t('Add Temperature Controller')}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          <details className="bt-thing-more">
            <summary>{t('Other ways: bookmarklet or browser console')}</summary>
            <p style={{ margin: '0.45rem 0' }}>
              <Trans
                text={t("Drag {bookmarklet} to your bookmarks bar, then click it on the device's page at brew.rapt.io.")}
                values={{
                  bookmarklet: (
                    <a
                      ref={(a) => a?.setAttribute('href', RAPT_THING_BOOKMARKLET)}
                      className="btn small"
                      onClick={(ev) => {
                        ev.preventDefault();
                        toast({
                          tone: 'info',
                          title: t('Drag this button to your bookmarks bar, then click it on brew.rapt.io'),
                        });
                      }}
                    >
                      {t('Get RAPT thingName')}
                    </a>
                  ),
                }}
              />
            </p>
            <p style={{ margin: '0 0 0.35rem' }}>{t('Or press F12 on that page, open the Console tab and run:')}</p>
            <div className="row" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
              <code style={{ fontSize: '0.78rem', overflowWrap: 'anywhere' }}>{RAPT_THING_CONSOLE_SNIPPET}</code>
              <button type="button" className="btn small" onClick={() => void copy(RAPT_THING_CONSOLE_SNIPPET)}>
                <Icon name="copy" size={14} /> {t('Copy')}
              </button>
            </div>
          </details>
        </form>
      )}
    </div>
  );
}
