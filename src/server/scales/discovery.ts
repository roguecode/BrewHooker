import type { FoundScale } from '@rapthooker/shared';
import type { Logger } from '../log.js';
import { browseService } from '../screens/discovery.js';

/** RogueBrew Scales on the network, from mDNS: they advertise _rbscale._tcp with their id, model, firmware and hub. */
export async function browseScales(log: Logger, ms = 3000): Promise<FoundScale[]> {
  const out: FoundScale[] = [];
  for (const { txt, ip, hostname } of await browseService(log, '_rbscale._tcp.local', ms)) {
    if (!txt.id || !/^[0-9a-f]{12}$/.test(txt.id)) continue;
    out.push({
      id: txt.id,
      model: txt.model ?? '',
      firmware: txt.fw ?? '',
      api: Number(txt.api ?? 1),
      ip,
      hostname,
      claimed: txt.claimed === '1',
      hub: txt.hub ?? '',
    });
  }
  return out;
}
