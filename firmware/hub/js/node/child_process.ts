/** node:child_process on the ESP32: there are no other programs to run (see system.ts). */
export { execFile, execFileSync, spawn, exec } from './system.js';
import { childProcess } from './system.js';
export default childProcess;
