/**
 * Before the hub's code starts on the ESP32: its folder on the microSD card and its config file, made the first time
 * with what suits the board. The config file is the owner's after that (as on a Pi) and is never rewritten.
 */
import { existsSync, mkdirSync, writeFileSync } from './node/fs.js';
import { DATA_DIR } from './runtime.js';

export const CONFIG_FILE = '/sd/rapthooker.config.json';

const DEFAULT_CONFIG = {
  // Port 80, so the hub opens at http://rapthooker.local/ without a port.
  host: '0.0.0.0',
  port: 80,
  dataDir: DATA_DIR,
};

mkdirSync(DATA_DIR, { recursive: true });
mkdirSync('/sd/tmp', { recursive: true });
if (!existsSync(CONFIG_FILE)) writeFileSync(CONFIG_FILE, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
process.env.RAPTHOOKER_CONFIG = CONFIG_FILE;
