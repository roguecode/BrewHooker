/** What the hub's JavaScript engine (QuickJS on the ESP32) offers natively: see ../main/js_host.c. */
interface RhMemory {
  internalFree: number;
  internalLowest: number;
  psramFree: number;
  psramTotal: number;
  /** Bytes the engine has allocated. */
  engineUsed: number;
  engineObjects: number;
  /** The least the engine's task has had left of its stack, in bytes. */
  stackFree: number;
  /** Free bytes in the engine's own heap. */
  arenaFree: number;
}

interface RhTuning {
  /** New allocations go in the engine's own heap (true) or the system's PSRAM heap. */
  arena?: boolean;
  /** Bytes allocated before the engine looks for cycles to collect. */
  gcThreshold?: number;
}

interface RhNatives {
  /** 0 debug, 1 info, 2 warn, 3 error. */
  log(level: number, text: string): void;
  /** Milliseconds since the hub started, to the microsecond. */
  now(): number;
  /** Calls fn once, after ms. */
  setTimer(ms: number, fn: () => void): number;
  clearTimer(id: number): void;
  memory(): RhMemory;
  gc(): void;
  /** For measuring: changes how the engine allocates; returns the settings now. */
  tune(settings?: RhTuning): Required<RhTuning>;
  /** fn(reason, promise) for each rejected promise nothing has handled once the promise jobs have run. */
  onUnhandledRejection(fn: (reason: unknown, promise: Promise<unknown>) => void): void;
}

// A global, so `var` (as in lib.dom.d.ts).
// eslint-disable-next-line no-var
declare var __rh: RhNatives;

/** SQLite, behaving as node:sqlite does: see ../main/js_sqlite.c. Handles are opaque. */
interface SqliteNatives {
  open(path: string, readOnly: boolean): object;
  close(db: object): void;
  exec(db: object, sql: string): void;
  prepare(db: object, sql: string): object;
  run(stmt: object, named: object | undefined, anon: unknown[]): { changes: number; lastInsertRowid: number };
  get(stmt: object, named: object | undefined, anon: unknown[]): Record<string, unknown> | undefined;
  all(stmt: object, named: object | undefined, anon: unknown[]): Record<string, unknown>[];
  iterStart(stmt: object, named: object | undefined, anon: unknown[]): void;
  iterNext(stmt: object): Record<string, unknown> | undefined;
  iterEnd(stmt: object): void;
  columns(stmt: object): string[];
  /** Copies the database into a new file; the number of pages copied. */
  backup(db: object, path: string): number;
  /** The same, a few pages at a time: backupStep is true once it's all copied, backupFinish gives the pages. */
  backupStart(db: object, path: string): object;
  backupStep(backup: object, pages: number): boolean;
  backupFinish(backup: object): number;
  /** PRAGMA quick_check on a read-only connection of its own, off the engine's task. */
  check(path: string): Promise<string[] | { message: string; errcode: number }>;
  version(): string;
}

// eslint-disable-next-line no-var
declare var __sqlite: SqliteNatives;

type Bytes = string | ArrayBuffer | ArrayBufferView;

/** Hashing, random bytes and files on the card: see ../main/js_node.c. File errors are like Node's (code, syscall, path). */
interface NodeNatives {
  hash(algorithm: string, ...chunks: Bytes[]): Uint8Array;
  hmac(algorithm: string, key: Bytes, ...chunks: Bytes[]): Uint8Array;
  random(n: number): Uint8Array;
  /** null when there's nothing there. */
  stat(path: string): { size: number; mtimeMs: number; isDirectory: boolean } | null;
  /** False when the folder was already there. */
  mkdir(path: string): boolean;
  readdir(path: string): string[];
  readFile(path: string): Uint8Array;
  /** Written and synced to the card before it returns. */
  writeFile(path: string, data: Bytes, append: boolean): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  statfs(path: string): { bsize: number; blocks: number; bavail: number; bfree: number };
  /** 'r', 'r+', 'w', 'wx' or 'a', as Node's; a descriptor. */
  open(path: string, flags: string): number;
  /** Up to `length` bytes, from `position` (or where it's got to). */
  read(fd: number, length: number, position?: number): Uint8Array;
  write(fd: number, data: Bytes, position?: number): number;
  close(fd: number): void;
  fsync(fd: number): void;
  interfaces(): Record<string, { address: string; netmask: string; family: 'IPv4' | 'IPv6'; mac: string; internal: boolean }[]>;
  hostname(): string;
  /** Restarts the board half a second from now. */
  restart(): void;
  board(): {
    id: string;
    name: string;
    chip: string;
    revision: number;
    cores: number;
    mhz: number;
    idf: string;
    firmware: string;
    psramBytes: number;
    flashBytes: number;
    /** The co-processor's ESP-Hosted firmware version. */
    radioFirmware: string;
    /** The co-processor: "ESP32-C6", or "ESP32-C5" on newer ESP32-P4-NANO boards. */
    radioChip: string;
  };
  /** The name saved for the hub on the network, the one it asked for when it joined, and the one it has. */
  networkName(): { want: string; asked: string; has: string };
  /** Why the board started ("a crash"), whether nobody asked for it, and the last crash's summary (main/log_file.c). */
  started(): { reason: string; unexpected: boolean; crash: string | null };
  /** Saves the name for the next start; throws a RangeError for a name that isn't one. */
  setNetworkName(name: string): void;
  /** The time zone saved ("Europe/Berlin"), or "" (UTC). */
  timeZone(): string;
  /** Saves the time zone with its POSIX rule, and uses it for local time from now on. */
  setTimeZone(name: string, rule: string): void;
  /** Everything on the card and every setting goes at the restart, a second from now (main/factory_reset.c). */
  factoryReset(): void;
  /** The hub's name and units chosen when it was set up on its screen or from a phone, once; null when nothing's new. */
  takeSetup(): { name?: string; units?: { gravity: 'sg' | 'plato'; temperature: 'C' | 'F' } } | null;
  scrypt(password: Bytes, salt: Bytes, keylen: number, N: number, r: number, p: number): Uint8Array;
  /** A new P-256 key pair: the uncompressed public point (65 bytes) and the private key (32 bytes). */
  ecKeys(): { publicKey: Uint8Array; privateKey: Uint8Array };
}

// eslint-disable-next-line no-var
declare var __node: NodeNatives;

interface HttpIncoming {
  method: string;
  url: string;
  ip: string;
  length: number;
  fd: number;
  headers: Record<string, string>;
}

/** The board's web server: see ../main/js_http.c. */
interface HttpNatives {
  listen(
    port: number,
    onRequest: (handle: object, info: HttpIncoming) => void,
    onWsOpen: (id: number, info: HttpIncoming) => void,
    onWsClose: (id: number) => void,
  ): void;
  /** The response's status line ("200 OK") and headers, before it's sent. */
  head(handle: object, status: string, headers: [string, string][]): void;
  /** The body: bytes, or its size once written to `file`. Rejects with statusCode 413 when it's over `max`. */
  read(handle: object, max: number, file?: string): Promise<Uint8Array | number>;
  send(handle: object, body: string | Uint8Array): Promise<void>;
  chunk(handle: object, body: string | Uint8Array): Promise<void>;
  end(handle: object): Promise<void>;
  /** A response that failed half-way: a 500 if nothing's gone, otherwise it ends without its last chunk. */
  abort(handle: object): Promise<void>;
  /** False when the socket has gone. */
  wsSend(id: number, text: string): boolean;
  wsClose(id: number): void;
}

// eslint-disable-next-line no-var
declare var __http: HttpNatives;

/** The board's HTTP client: see ../main/js_fetch.c. Failures have Node's codes (ENOTFOUND, ECONNREFUSED...). */
interface FetchNatives {
  /** Starts connecting; `length` is the body's (-1: sent in chunks). Each request is closed with close(). */
  request(o: { method: string; url: string; headers: [string, string][]; length: number; timeout: number }): object;
  write(handle: object, data: string | Uint8Array): Promise<void>;
  /** Ends the body; the response's status, length (-1 when not known) and headers. */
  response(handle: object): Promise<{ status: number; length: number; headers: [string, string][] }>;
  /** Up to `max` bytes (none at the end); with `all` the rest, failing past `max`; with `file`, saved there, and its size. */
  read(handle: object, max: number, all: boolean, file?: string): Promise<Uint8Array | number>;
  close(handle: object): void;
}

// eslint-disable-next-line no-var
declare var __fetch: FetchNatives;

/** The hub's own Bluetooth: see ../main/js_ble.c. */
interface BleNatives {
  /** Listens for adverts whose manufacturer data (company id first, little-endian) starts with one of `patterns`. */
  start(
    options: { active: boolean; patterns: Uint8Array[]; intervalMs?: number; windowMs?: number },
    onAdvert: (address: string, rssi: number, manufacturer: [number, Uint8Array][]) => void,
    onState: (state: 'starting' | 'scanning' | 'error', message: string | null) => void,
  ): void;
  stop(): void;
}

// eslint-disable-next-line no-var
declare var __ble: BleNatives;

/** The board's own screen: see ../main/ui.c. */
interface DisplayNatives {
  /** The board has a screen and it started. */
  available(): boolean;
  /** What to show: { hub: {...}, cards: [...] } as JSON (js/esp/screen-feed.ts). */
  update(json: string): void;
  /** The screen's settings (main/ui.c): serial changes when what it shows needs fetching again. */
  prefs(): { view: 'focus' | 'grid' | 'list'; rotate: number; range: 'auto' | '24h' | '7d'; serial: number; demo: boolean };
}

// eslint-disable-next-line no-var
declare var __display: DisplayNatives;

/** MQTT on ESP-IDF's client: see ../main/js_mqtt.c. Clients are numbers; what happens to them goes to the handler. */
interface MqttNatives {
  connect(opts: {
    uri: string;
    clientId: string;
    username?: string;
    password?: string;
    keepalive: number;
    timeoutMs: number;
    clean: boolean;
    will?: { topic: string; payload: string | Uint8Array; qos: number; retain: boolean };
  }): number;
  /** The message's id (0 for QoS 0), or -1 when it couldn't be queued. */
  publish(id: number, topic: string, payload: string | Uint8Array, qos: number, retain: boolean): number;
  subscribe(id: number, topics: string[], qos: number): number;
  /** False if it had already ended. An "end" follows. */
  end(id: number, force: boolean): boolean;
  /**
   * what: "connect", "close", "end"; "error" (a: { message, code }); "message" (a: topic, b: payload, c: retained);
   * "ack" (a: the message's or subscription's id).
   */
  setHandler(fn: (id: number, what: string, a?: unknown, b?: unknown, c?: unknown) => void): void;
}

// eslint-disable-next-line no-var
declare var __mqtt: MqttNatives;

/** TCP connections, plain or TLS, and STARTTLS: see ../main/js_net.c. Events go to the handler, "close" last. */
interface NetNatives {
  open(host: string, port: number, tls: boolean, timeoutMs: number): number;
  write(id: number, data: string | Uint8Array): boolean;
  startTls(id: number): boolean;
  close(id: number): boolean;
  /** what: "connect", "secure", "data" (a: bytes), "error" (a: { code, message }), "close". */
  setHandler(fn: (id: number, what: string, a?: unknown) => void): void;
}

// eslint-disable-next-line no-var
declare var __net: NetNatives;

/** Installing a release's firmware: see ../main/js_ota.c. */
interface OtaNatives {
  /** Downloads the image into the other app slot and checks it; the board starts it at the next restart. */
  install(url: string): Promise<{ ok: boolean; error?: string; version: string }>;
  /** "trial" for a firmware not kept yet (just installed), otherwise "confirmed". */
  state(): 'trial' | 'confirmed';
  confirm(): boolean;
  /** This board and chip, as release assets are named: rapthooker-<version>-<asset>.bin */
  asset(): string;
  /** The app slot running ("ota_0" or "ota_1"). */
  slot(): string;
}

// eslint-disable-next-line no-var
declare var __ota: OtaNatives;

/** The RAPTHOOKER USB stick: see ../main/usb_drive.c. */
interface UsbNatives {
  /** Plugged in and mounted at /usb. */
  mounted(): boolean;
}

// eslint-disable-next-line no-var
declare var __usb: UsbNatives;

/** Boards plugged into the USB port, set up as esptool does on a Pi: see ../main/usb_serial.c. One job at a time. */
interface UsbSerialNatives {
  /** The serial ports of the boards plugged in: "usb1"..., with the USB ids in hex. */
  ports(): { path: string; name: string; vid: string; pid: string }[];
  /** A job is running or waiting. */
  busy(): boolean;
  /** The chip, through its boot loader; it restarts after. Rejects with an Error that has a code: 'busy', 'no-board', 'failed'. */
  identify(path: string): Promise<{ description: string; mac: string; flashMb: number | null }>;
  /** Writes the regions and checks them; leaves the board in its boot loader. Rejects as identify. */
  write(path: string, regions: { at: number; data: Uint8Array }[], onProgress: (percent: number) => void): Promise<void>;
  /**
   * Restarts the board and passes what it prints, whole lines joined by "\n", until onLines returns true or ms runs
   * out. False if the port couldn't be opened.
   */
  watch(path: string, ms: number, onLines: (text: string) => boolean): Promise<boolean>;
  /** Asks the boards "?RHSCREEN" without restarting them: "<path>\t<json>\n" for each that answered. */
  whois(paths: string[], ms: number): Promise<string>;
}

// eslint-disable-next-line no-var
declare var __usbSerial: UsbSerialNatives;

/** Pictures for screens: see ../main/pictures.c. */
interface PicturesNatives {
  /** The SVG drawn and encoded; background is "#rrggbb". */
  render(svg: string, format: 'png' | 'jpg' | 'bmp', background: string): Promise<Uint8Array>;
  /** The Inter TrueType files, in src/server/screen/assets.ts FONT_FILES order. */
  fonts(): Uint8Array[];
}

// eslint-disable-next-line no-var
declare var __pictures: PicturesNatives;

/** Setting screens and iSpindels up over Wi-Fi: see ../main/js_wifi.c. */
interface WifiNatives {
  /** Every access point seen on 2.4 GHz (where screens and iSpindels are), strongest first. */
  scan(): Promise<{ ssid: string; bssid: string; rssi: number; channel: number; secure: boolean }[]>;
  /** Onto an open hotspot for now (never saved), with an address on it within timeoutMs. */
  join(ssid: string, timeoutMs: number): Promise<{ ok: boolean; error?: string; ip: string }>;
  /** Back on the hub's own network from a hotspot. */
  leave(timeoutMs: number): Promise<{ ok: boolean; error?: string; ip: string }>;
  /** The Wi-Fi network it's on (or trying); `ethernet`: on the network by cable too (a board with Ethernet). */
  status(): {
    ssid: string;
    connected: boolean;
    channel: number;
    rssi: number;
    ip: string;
    hotspot: boolean;
    knowsPassword: boolean;
    ethernet: boolean;
  };
  /** The saved network's password, when ssid is that network. */
  password(ssid: string): string | null;
  /** The hub's own Wi-Fi, where its password can be set (a board without a screen); otherwise null. */
  hotspot(): { ssid: string; defaultPassword: boolean } | null;
  /** Keeps a new password for it on the card and uses it from now on; throws for one WPA2 won't take. */
  setHotspotPassword(password: string): void;
}

// eslint-disable-next-line no-var
declare var __wifi: WifiNatives;
