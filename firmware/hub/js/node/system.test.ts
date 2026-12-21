import { describe, expect, it } from 'vitest';
import { execFile } from './system';

describe('execFile on the ESP32', () => {
  it('fails as a missing program does, without an error nobody hears', async () => {
    // The hub looks Tailscale up this way: an unheard 'error' on the child would be thrown and logged as a crash.
    const err = await new Promise((resolve) => execFile('tailscale', ['status', '--json'], (e: Error | null) => resolve(e)));
    expect(err).toMatchObject({ code: 'ENOENT' });
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
});
