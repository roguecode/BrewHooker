/**
 * fetch() and its classes as globals. Separate from runtime.ts, and imported after it: they use the stream modules,
 * which need runtime.ts's process and AbortController as they load.
 */
import { fetch, Headers, Response } from './node/fetch.js';

const g = globalThis as Record<string, unknown>;
g.fetch = fetch;
g.Headers = Headers;
g.Response = Response;
