/** The hub on the ESP32: Node's globals, the card and config, then the hub's own code (src/server/main.ts) as it is. */
import './runtime.js';
import './fetch-global.js';
import './setup.js';
import '../../../src/server/main.js';
// The board's own screen, fed from the hub's API once it's up.
import './esp/screen-feed.js';
