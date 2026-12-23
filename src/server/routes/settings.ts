import { existsSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { hubSettingsSchema, settingsBodySchema, type HubSettings, type HubStatus } from '@rapthooker/shared';
import { hotspotWarning } from '../system/hardware.js';
import { detectPlatform, type Platform } from '../system/platform.js';
import type { RouteContext } from './context.js';

export function settingsRoutes({ app, s, owner, isOwner }: RouteContext): void {
  const { store, pills, settings } = s;
  let platform: Platform | null = null;

  app.get('/api/settings', async () => ({ units: settings.units(), ignored: pills.ignoredAddresses() }));

  app.put('/api/settings', owner, async (req) => {
    const body = settingsBodySchema.parse(req.body);
    settings.setUnits(body.units);
    return { units: settings.units(), ignored: pills.ignoredAddresses() };
  });

  app.get('/api/settings/hub', async (): Promise<HubSettings> => settings.hub());

  // Saved over what's saved: a client from before the Bluetooth switch (or pressure units) existed leaves it as it is.
  app.put('/api/settings/hub', owner, async (req): Promise<HubSettings> => {
    const current = settings.hub();
    const body = hubSettingsSchema.parse(req.body);
    return settings.setHub({ ...current, ...body, units: { ...current.units, ...body.units } });
  });

  let rowCache = { at: 0, n: 0 };
  app.get('/api/status', async (req): Promise<HubStatus> => {
    const now = Date.now();
    if (now - rowCache.at > 5 * 60_000) rowCache = { at: now, n: store.countReadings() };
    const size = (p: string) => (existsSync(p) ? statSync(p).size : 0);
    const hotspot = isOwner(req) ? hotspotWarning((platform ??= detectPlatform())) : null;
    return {
      version: s.version,
      startedAt: s.startedAt,
      now,
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      hostname: hostname(),
      clockSynced: s.clock.trusted,
      ble: s.scanner.status,
      dbSizeBytes: size(store.path) + size(`${store.path}-wal`),
      readings: rowCache.n,
      lastBackup: s.maintenance.lastBackup,
      backupError: s.maintenance.backupError,
      backups: s.maintenance.status(),
      disk: s.system.disk(),
      warnings: hotspot ? [...s.system.warnings(), hotspot] : s.system.warnings(),
      mqtt: s.mqtt.status,
      update: s.updates.info(),
    };
  });
}
