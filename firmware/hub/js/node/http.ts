/** node:http on the ESP32: requests over the board's HTTP client (fetch.ts); no servers (see system.ts). */
import { createServer } from './system.js';
import { ClientRequest, get, IncomingMessage, request } from './fetch.js';

export { ClientRequest, createServer, get, IncomingMessage, request };
export default { ClientRequest, createServer, get, IncomingMessage, request };
