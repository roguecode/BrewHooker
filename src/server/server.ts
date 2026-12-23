import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import { z } from 'zod';
import type { Session } from '@rapthooker/shared';
import type { Config } from './config.js';
import type { Store } from './db.js';
import { PillError, type PillService } from './pills.js';
import { BrewError, type BrewService } from './brews.js';
import { WebhookError, type WebhookService } from './webhooks.js';
import { AlertError, type AlertService } from './alerts.js';
import type { PushService } from './push.js';
import type { Maintenance } from './maintenance.js';
import type { Scanner } from './ble/scanner.js';
import { BluetoothRecorder, RecordingError } from './ble/recording.js';
import type { ClockGuard } from './clock.js';
import { Auth, crossSiteRequest, PinError } from './auth.js';
import type { Settings } from './settings.js';
import type { MqttService } from './mqtt.js';
import { ChannelError, type ChannelService } from './channels.js';
import type { UpdateService } from './updates.js';
import type { SystemService } from './system.js';
import type { TokenService } from './tokens.js';
import { ScreenError, type ScreenManager } from './screens/index.js';
import { IspindelError, type IspindelService } from './ispindel/service.js';
import { KegError, KegService } from './kegs.js';
import { KegTypeService } from './kegTypes.js';
import { ProfileError, ProfileService } from './profiles.js';
import { NoScaleUsb, ScaleError, ScaleService } from './scales/index.js';
import { NoScaleFirmware } from './scales/firmware-source.js';
import { NoWifi } from './screens/wifi/types.js';
import type { Logger } from './log.js';
import type { LogBuffer } from './logbuffer.js';
import type { RouteContext } from './routes/context.js';
import { sessionRoutes, setPinCookie } from './routes/session.js';
import { pillRoutes } from './routes/pills.js';
import { brewRoutes } from './routes/brews.js';
import { webhookRoutes } from './routes/webhooks.js';
import { alertRoutes } from './routes/alerts.js';
import { pushRoutes } from './routes/push.js';
import { settingsRoutes } from './routes/settings.js';
import { broadcaster, liveRoutes, type LiveSockets } from './routes/live.js';
import { webRoutes } from './routes/web.js';
import { systemRoutes } from './routes/system.js';
import { backupRoutes } from './routes/backups.js';
import { mqttRoutes } from './routes/mqtt.js';
import { channelRoutes } from './routes/channels.js';
import { tokenRoutes } from './routes/tokens.js';
import { relayRoutes } from './routes/relay.js';
import { bluetoothRoutes } from './routes/bluetooth.js';
import { ispindelRoutes } from './routes/ispindel.js';
import { kegRoutes } from './routes/kegs.js';
import { profileRoutes } from './routes/profiles.js';
import { updateRoutes } from './routes/updates.js';
import { screenRoutes } from './routes/screen.js';
import { screensRoutes } from './routes/screens.js';
import { scaleRoutes } from './routes/scales.js';

export { Settings, type NotificationUnits } from './settings.js';

export interface Services {
  config: Config;
  store: Store;
  pills: PillService;
  brews: BrewService;
  webhooks: WebhookService;
  alerts: AlertService;
  push: PushService;
  maintenance: Maintenance;
  scanner: Scanner;
  clock: ClockGuard;
  settings: Settings;
  mqtt: MqttService;
  channels: ChannelService;
  updates: UpdateService;
  system: SystemService;
  tokens: TokenService;
  screens: ScreenManager;
  ispindel: IspindelService;
  /** Kegs under Laser Levels: made by buildServer when not given (tests). */
  kegs?: KegService;
  kegTypes?: KegTypeService;
  /** Brew profiles: made by buildServer when not given (tests). */
  profiles?: ProfileService;
  /** RogueBrew Scales: one that has none and can't set any up is made by buildServer when not given (tests). */
  scales?: ScaleService;
  /** Bluetooth recordings: made by buildServer when not given (tests: relays only). */
  recorder?: BluetoothRecorder;
  logs: LogBuffer;
  version: string;
  startedAt: number;
}

function cookieSecret(dataDir: string): string {
  const file = join(dataDir, 'cookie-secret');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  const secret = randomBytes(32).toString('hex');
  writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

export async function buildServer(s: Services, opts: { logger?: FastifyBaseLogger } = {}): Promise<FastifyInstance> {
  const { config, store } = s;
  const app = (opts.logger
    ? Fastify({ loggerInstance: opts.logger, logController: new LogController({ disableRequestLogging: true }) })
    : Fastify({ logger: false })) as unknown as FastifyInstance;
  const auth = new Auth(config.auth, store, s.tokens);

  await app.register(cookie, { secret: cookieSecret(config.dataDir) });
  await app.register(websocket);

  app.decorateRequest('session', null);
  app.addHook('onRequest', async (req, reply) => {
    if (crossSiteRequest(req)) {
      return reply.code(403).send({ error: 'Changes can only be made from the BrewHooker app itself, not from another website.' });
    }
    const session = auth.session(req);
    (req as FastifyRequest & { session: Session }).session = session;
    // A sign-in from before the clock was set, now that it is: dated, so it lasts as long as any other.
    const renewed = session.via === 'pin' ? auth.renewedPinCookie(req) : null;
    if (renewed) setPinCookie(reply, auth, renewed, session.secure);
  });
  const sessionOf = (req: FastifyRequest) => (req as FastifyRequest & { session: Session }).session;
  const isOwner = (req: FastifyRequest) => sessionOf(req).role === 'owner';
  const requireOwner = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isOwner(req)) return reply.code(403).send({ error: 'Only the owner can do that. Sign in with the PIN under Settings.' });
  };
  const owner = { preHandler: requireOwner };

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof z.ZodError) {
      return reply
        .code(400)
        .send({ error: err.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ') });
    }
    const known =
      err instanceof PillError ||
      err instanceof BrewError ||
      err instanceof WebhookError ||
      err instanceof AlertError ||
      err instanceof ChannelError ||
      err instanceof ScreenError ||
      err instanceof IspindelError ||
      err instanceof KegError ||
      err instanceof ProfileError ||
      err instanceof ScaleError ||
      err instanceof RecordingError ||
      err instanceof PinError;
    const status = known ? err.statusCode! : (err.statusCode ?? 500);
    if (status >= 500) app.log.error(err);
    return reply.code(status).send({ error: err.message });
  });

  const sockets: LiveSockets = new Map();
  if (!s.kegs) {
    s.kegs = new KegService(store, s.pills, app.log as unknown as Logger);
    s.kegs.load();
  }
  s.profiles ??= new ProfileService(store, s.brews, s.alerts, app.log as unknown as Logger, (id) => s.channels.get(id) !== null);
  s.scales ??= new ScaleService({
    store,
    pills: s.pills,
    tokens: s.tokens,
    settings: s.settings,
    wifi: new NoWifi('off'),
    usb: new NoScaleUsb('off'),
    firmware: new NoScaleFirmware(),
    addresses: async () => [],
    lookup: async () => null,
    browse: async () => [],
    log: app.log as unknown as Logger,
  });
  const { scales } = s;
  s.kegs.changePlatform = (pillId, patch) => scales.patchPlatform(pillId, patch);
  s.kegTypes ??= new KegTypeService(store);
  s.kegs.scales = scales;
  s.pills.keepsKegs = (pillId) => scales.keepsKegs(pillId);
  scales.useKegs(s.kegs, s.kegTypes);
  s.recorder ??= new BluetoothRecorder({
    listen: () => "This hub can't record with its own Bluetooth",
    scanner: s.scanner,
    log: app.log as unknown as Logger,
    version: s.version,
  });
  const ctx: RouteContext = { app, s, auth, sessionOf, isOwner, owner, broadcast: broadcaster(sockets) };

  sessionRoutes(ctx);
  pillRoutes(ctx);
  brewRoutes(ctx);
  webhookRoutes(ctx);
  alertRoutes(ctx);
  pushRoutes(ctx);
  settingsRoutes(ctx);
  systemRoutes(ctx);
  backupRoutes(ctx);
  mqttRoutes(ctx);
  channelRoutes(ctx);
  tokenRoutes(ctx);
  relayRoutes(ctx);
  bluetoothRoutes(ctx);
  ispindelRoutes(ctx);
  kegRoutes(ctx);
  profileRoutes(ctx);
  updateRoutes(ctx);
  screenRoutes(ctx);
  screensRoutes(ctx);
  scaleRoutes(ctx);
  liveRoutes(ctx, sockets);
  await webRoutes(ctx);

  return app;
}
