/**
 * Every time zone Node knows, as a POSIX TZ rule ("STD-1DST,M3.5.0,M10.5.0/3"), for js/node/intl.ts on the ESP32.
 * Made from Node's own zone data when the hub is bundled, by finding next year's clock changes in each zone. The
 * names are placeholders: only the offsets and the changes are used.
 */

const DAY = 86_400_000;
const MINUTE = 60_000;

/** "-1" (POSIX counts west of UTC as positive) from minutes east of UTC. */
function posixOffset(east) {
  const west = -east;
  const a = Math.abs(west);
  const h = Math.floor(a / 60);
  const m = a % 60;
  return `${west < 0 ? '-' : ''}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

function offsetAt(fmt, t) {
  const name = fmt.formatToParts(t).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

export function posixRule(zone, year) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' });
  const start = Date.UTC(year, 0, 1);
  const end = Date.UTC(year + 1, 0, 1);
  const changes = [];
  let prev = offsetAt(fmt, start);
  for (let t = start + DAY; t <= end; t += DAY) {
    const now = offsetAt(fmt, t);
    if (now === prev) continue;
    let lo = t - DAY;
    let hi = t;
    while (hi - lo > MINUTE) {
      const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE;
      if (offsetAt(fmt, mid) === prev) lo = mid;
      else hi = mid;
    }
    changes.push({ at: hi, from: prev, to: now });
    prev = now;
  }
  const toDst = changes.find((c) => c.to > c.from);
  const toStd = changes.find((c) => c.to < c.from);
  if (changes.length !== 2 || !toDst || !toStd) return `STD${posixOffset(prev)}`;
  const rule = (c) => {
    // The wall clock just before the change, as POSIX gives it.
    const local = new Date(c.at + c.from * MINUTE);
    const d = local.getUTCDate();
    const month = local.getUTCMonth() + 1;
    const days = new Date(Date.UTC(local.getUTCFullYear(), month, 0)).getUTCDate();
    const week = d + 7 > days ? 5 : Math.ceil(d / 7);
    const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
    const time = mins === 120 ? '' : `/${Math.floor(mins / 60)}${mins % 60 ? `:${String(mins % 60).padStart(2, '0')}` : ''}`;
    return `M${month}.${week}.${local.getUTCDay()}${time}`;
  };
  const std = toStd.to;
  const dst = toDst.to;
  return `STD${posixOffset(std)}DST${dst - std === 60 ? '' : posixOffset(dst)},${rule(toDst)},${rule(toStd)}`;
}

export function posixZones(year = new Date().getUTCFullYear() + 1) {
  const out = { UTC: 'STD0' };
  for (const zone of Intl.supportedValuesOf('timeZone')) {
    try {
      out[zone] = posixRule(zone, year);
    } catch {
      // A zone this Node can't format: left out.
    }
  }
  return out;
}
