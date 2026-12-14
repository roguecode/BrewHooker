/** node:worker_threads on the ESP32: none (see system.ts). */
export { Worker } from './system.js';
import { workerThreads } from './system.js';
export const isMainThread = true;
export const parentPort = null;
export const workerData = null;
export default workerThreads;
