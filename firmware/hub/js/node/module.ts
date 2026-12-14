/** node:module on the ESP32: no require() (see system.ts). */
export { createRequire } from './system.js';
import { moduleApi } from './system.js';
export default moduleApi;
