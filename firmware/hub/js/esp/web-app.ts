/**
 * The web app on the ESP32, in place of src/server/routes/web.ts: the board's own server sends it (main/js_http.c),
 * with index.html for the app's pages, so only the API's "not found" is left here.
 */
import type { RouteContext } from '../../../../src/server/routes/context.js';

export async function webRoutes({ app }: RouteContext): Promise<void> {
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'Not found' }));
}
