/**
 * Before the hub's code starts on the ESP32: its folder on the microSD card and its config file, made the first time
 * with what suits the board. The config file is the owner's after that (as on a Pi) and is never rewritten.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from './node/fs.js';
import { DATA_DIR } from './runtime.js';

declare const __RAPTHOOKER_ESP_RELEASE__: boolean | undefined;

export const CONFIG_FILE = '/sd/rapthooker.config.json';
/** js/esp/updater.ts's folder (outside the data folder, which backups and restores are about). */
export const UPDATER_DIR = '/sd/rapthooker-updater';

const DEFAULT_CONFIG = {
  // Port 80, so the hub opens at http://brewhooker.local/ without a port.
  host: '0.0.0.0',
  port: 80,
  dataDir: DATA_DIR,
};

mkdirSync(DATA_DIR, { recursive: true });
mkdirSync('/sd/tmp', { recursive: true });
// Empty when the power went as it was first made: made again (an owner's config is never empty).
if (!existsSync(CONFIG_FILE) || statSync(CONFIG_FILE).size === 0)
  writeFileSync(CONFIG_FILE, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
process.env.RAPTHOOKER_CONFIG = CONFIG_FILE;
// The time zone set in Settings → Hardware (main/tz.c), for Intl as the C library has it.
process.env.TZ = __node.timeZone() || 'UTC';

/** The data folder the config names. */
export function dataDir(): string {
  try {
    const config = JSON.parse(String(readFileSync(CONFIG_FILE, 'utf8'))) as { dataDir?: unknown };
    return typeof config.dataDir === 'string' && config.dataDir ? config.dataDir : DATA_DIR;
  } catch {
    return DATA_DIR;
  }
}

function keep(file: string, text: string): void {
  try {
    if (existsSync(file) && String(readFileSync(file, 'utf8')) === text) return;
  } catch {
    // Rewritten below.
  }
  writeFileSync(file, text);
}

// src/server/updates.ts looks for a Pi's updater: its marker, its installer and the systemd unit watching for requests.
// These say this board's updater (js/esp/updater.ts) is there instead, so the hub offers updates as on a Pi. A build
// made outside a release is a development build, as one deployed from source is on a Pi.
mkdirSync(`${UPDATER_DIR}/deploy`, { recursive: true });
keep(`${UPDATER_DIR}/.installer`, 'esp32\n');
keep(`${UPDATER_DIR}/deploy/install.sh`, '# The ESP32 hub installs releases itself: see firmware/hub/js/esp/updater.ts.\n');
keep(`${UPDATER_DIR}/update.path`, `${dataDir()}/update-request\n`);
if (__RAPTHOOKER_ESP_RELEASE__ === true) rmSync(`${UPDATER_DIR}/.dev-build`, { force: true });
else keep(`${UPDATER_DIR}/.dev-build`, 'built from source\n');
process.env.RAPTHOOKER_INSTALL_MARKER = `${UPDATER_DIR}/.installer`;
process.env.RAPTHOOKER_UPDATE_UNIT = `${UPDATER_DIR}/update.path`;
