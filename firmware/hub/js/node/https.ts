/** node:https on the ESP32: requests over the board's HTTP client, with the usual root certificates (fetch.ts). */
import { createServer } from './system.js';
import { httpsRequest as request, IncomingMessage } from './fetch.js';

export { createServer, IncomingMessage, request };
export default { createServer, IncomingMessage, request };
