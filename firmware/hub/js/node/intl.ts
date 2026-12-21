/**
 * Intl on the ESP32 (QuickJS has none), as much as the hub's code uses: numbers, plurals and the clock in the
 * languages screens are drawn in (src/server/screen/locales.json), and time zones. Each answers as Node's Intl does
 * for those languages. Time zones are POSIX rules js/build.mjs makes from Node's own zone data when it bundles the hub.
 */

declare const __RAPTHOOKER_TZ__: Record<string, string>;

const ZONES: Record<string, string> = typeof __RAPTHOOKER_TZ__ === 'object' ? __RAPTHOOKER_TZ__ : { UTC: 'UTC0' };
const ZONE_NAMES = new Map(Object.keys(ZONES).map((z) => [z.toLowerCase(), z]));

/** A zone's POSIX rule ("CET-1CEST,M3.5.0,M10.5.0/3"), for the C library's local time; null for a zone it hasn't. */
export const posixRule = (zone: string): string | null => ZONES[ZONE_NAMES.get(zone.toLowerCase()) ?? ''] ?? null;

function canonical(tag: string): string {
  if (typeof tag !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag))
    throw new RangeError(`Incorrect locale information provided`);
  return tag
    .split('-')
    .map((part, i) => {
      if (i === 0) return part.toLowerCase();
      if (part.length === 2) return part.toUpperCase();
      if (part.length === 4) return part[0]!.toUpperCase() + part.slice(1).toLowerCase();
      return part.toLowerCase();
    })
    .join('-');
}

function localeOf(locales: unknown): string {
  const list = Array.isArray(locales) ? locales : locales === undefined ? [] : [locales];
  for (const l of list) {
    try {
      return canonical(String(l));
    } catch {
      // the next one
    }
  }
  return 'en';
}

const language = (locale: string): string => locale.split('-')[0]!;

// ---------------------------------------------------------------- numbers

/** Thousands separator, decimal separator, and the fewest digits before the first group that are grouped (+3). */
const SEPARATORS: Record<string, [string, string, number]> = {
  en: [',', '.', 1],
  de: ['.', ',', 1],
  es: ['.', ',', 2],
  fr: ['\u202f', ',', 1],
  it: ['.', ',', 2],
  nl: ['.', ',', 1],
  pl: ['\u00a0', ',', 2],
  pt: ['.', ',', 1],
};

interface NumberOptions {
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  useGrouping?: boolean;
}

class NumberFormat {
  private readonly locale: string;
  private readonly min: number;
  private readonly max: number;
  private readonly grouping: boolean;

  constructor(locales?: unknown, opts: NumberOptions = {}) {
    this.locale = localeOf(locales);
    this.min = opts.minimumFractionDigits ?? 0;
    this.max = Math.max(this.min, opts.maximumFractionDigits ?? Math.max(this.min, 3));
    this.grouping = opts.useGrouping !== false;
  }

  format(value: number | bigint): string {
    const n = Number(value);
    if (Number.isNaN(n)) return 'NaN';
    if (!Number.isFinite(n)) return n < 0 ? '-∞' : '∞';
    const [group, decimal, minGroup] = SEPARATORS[language(this.locale)] ?? SEPARATORS.en!;
    let [int, frac = ''] = Math.abs(n).toFixed(this.max).split('.');
    while (frac.length > this.min && frac.endsWith('0')) frac = frac.slice(0, -1);
    if (this.grouping && int!.length >= 3 + minGroup) int = int!.replace(/\B(?=(\d{3})+(?!\d))/g, group);
    const negative = n < 0 && (Number(int!.replace(/\D/g, '')) > 0 || /[1-9]/.test(frac));
    return `${negative ? '-' : ''}${int}${frac ? decimal + frac : ''}`;
  }

  resolvedOptions(): { locale: string; minimumFractionDigits: number; maximumFractionDigits: number } {
    return { locale: this.locale, minimumFractionDigits: this.min, maximumFractionDigits: this.max };
  }
}

// ---------------------------------------------------------------- plurals (CLDR's rules for these languages)

class PluralRules {
  private readonly locale: string;

  constructor(locales?: unknown) {
    this.locale = localeOf(locales);
  }

  select(value: number): 'zero' | 'one' | 'two' | 'few' | 'many' | 'other' {
    const n = Math.abs(Number(value));
    const i = Math.floor(n);
    const whole = n === i;
    const lang = language(this.locale);
    const million = whole && i !== 0 && i % 1_000_000 === 0;
    switch (lang) {
      case 'fr':
      case 'pt':
        if (i === 0 || i === 1) return 'one';
        return million ? 'many' : 'other';
      case 'es':
        if (n === 1) return 'one';
        return million ? 'many' : 'other';
      case 'it':
        if (i === 1 && whole) return 'one';
        return million ? 'many' : 'other';
      case 'pl':
        if (!whole) return 'other';
        if (i === 1) return 'one';
        if (i % 10 >= 2 && i % 10 <= 4 && !(i % 100 >= 12 && i % 100 <= 14)) return 'few';
        return 'many';
      default:
        return i === 1 && whole ? 'one' : 'other';
    }
  }

  resolvedOptions(): { locale: string } {
    return { locale: this.locale };
  }
}

// ---------------------------------------------------------------- time zones and the clock

interface Change {
  month: number;
  week: number;
  day: number;
  /** Minutes after midnight, local time before the change. */
  at: number;
}

interface Zone {
  std: number;
  dst: number | null;
  start?: Change;
  end?: Change;
}

const zoneCache = new Map<string, Zone>();

/** "-1" (POSIX: west of UTC is positive) as minutes east of UTC. */
function posixOffset(s: string): number {
  const m = /^([+-]?)(\d+)(?::(\d+))?(?::(\d+))?$/.exec(s);
  if (!m) return 0;
  const minutes = Number(m[2]) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 60;
  return m[1] === '-' ? minutes : -minutes;
}

function changeOf(s: string | undefined): Change | undefined {
  const m = s ? /^M(\d+)\.(\d)\.(\d)(?:\/([+-]?\d+)(?::(\d+))?)?$/.exec(s) : null;
  if (!m) return undefined;
  const hours = m[4] === undefined ? 2 : Number(m[4]);
  return { month: Number(m[1]), week: Number(m[2]), day: Number(m[3]), at: hours * 60 + Math.sign(hours || 1) * Number(m[5] ?? 0) };
}

function zoneOf(name: string): Zone {
  let z = zoneCache.get(name);
  if (z) return z;
  const posix = ZONES[name] ?? 'UTC0';
  const [head = '', startRule, endRule] = posix.split(',');
  const m = /^(?:<[^>]+>|[A-Za-z]+)([+-]?[\d:]+)(?:(?:<[^>]+>|[A-Za-z]+)([+-]?[\d:]+)?)?$/.exec(head);
  const std = m ? posixOffset(m[1]!) : 0;
  const hasDst = m ? /^(?:<[^>]+>|[A-Za-z]+)[+-]?[\d:]+(?:<[^>]+>|[A-Za-z]+)/.test(head) : false;
  z = { std, dst: hasDst ? (m?.[2] ? posixOffset(m[2]) : std + 60) : null, start: changeOf(startRule), end: changeOf(endRule) };
  zoneCache.set(name, z);
  return z;
}

/** When a change happens in a year, in UTC milliseconds. */
function changeAt(year: number, c: Change, offsetBefore: number): number {
  const first = new Date(Date.UTC(year, c.month - 1, 1)).getUTCDay();
  let day = 1 + ((c.day - first + 7) % 7) + (c.week - 1) * 7;
  const days = new Date(Date.UTC(year, c.month, 0)).getUTCDate();
  while (day > days) day -= 7;
  return Date.UTC(year, c.month - 1, day) + (c.at - offsetBefore) * 60_000;
}

/** Minutes east of UTC in a zone at an instant. */
export function zoneOffset(name: string, ms: number): number {
  const z = zoneOf(name);
  if (z.dst === null || !z.start || !z.end) return z.std;
  const year = new Date(ms + z.std * 60_000).getUTCFullYear();
  const start = changeAt(year, z.start, z.std);
  const end = changeAt(year, z.end, z.dst);
  const inDst = start < end ? ms >= start && ms < end : ms >= start || ms < end;
  return inDst ? z.dst : z.std;
}

function zoneName(tz: unknown): string {
  if (tz === undefined) {
    const env = typeof process === 'object' ? process.env.TZ : undefined;
    return env && ZONE_NAMES.has(env.toLowerCase()) ? ZONE_NAMES.get(env.toLowerCase())! : 'UTC';
  }
  const found = ZONE_NAMES.get(String(tz).toLowerCase()) ?? (/^(etc\/)?(utc|gmt)$/i.test(String(tz)) ? 'UTC' : undefined);
  if (!found) throw new RangeError(`Invalid time zone specified: ${String(tz)}`);
  return found;
}

/** Languages whose clock is 12-hour (en, apart from these regions). */
const TWENTY_FOUR_HOUR_ENGLISH = new Set(['GB', 'IE', 'ZA', 'NG', 'KE', 'MT', 'SG', 'HK', 'DE', 'NL', 'FR', 'BE', 'CH', 'AT']);

interface DateOptions {
  timeZone?: string;
  hour?: 'numeric' | '2-digit';
  minute?: 'numeric' | '2-digit';
  hour12?: boolean;
}

class DateTimeFormat {
  private readonly locale: string;
  private readonly zone: string;
  private readonly opts: DateOptions;

  constructor(locales?: unknown, opts: DateOptions = {}) {
    this.locale = localeOf(locales);
    this.zone = zoneName(opts.timeZone);
    this.opts = opts;
  }

  private twelveHour(): boolean {
    if (this.opts.hour12 !== undefined) return this.opts.hour12;
    const [lang, region] = this.locale.split('-');
    return lang === 'en' && !TWENTY_FOUR_HOUR_ENGLISH.has(region ?? '');
  }

  format(date?: Date | number): string {
    const ms = date === undefined ? Date.now() : typeof date === 'number' ? date : date.getTime();
    const local = new Date(ms + zoneOffset(this.zone, ms) * 60_000);
    const h = local.getUTCHours();
    const mm = String(local.getUTCMinutes()).padStart(2, '0');
    if (this.opts.hour === undefined && this.opts.minute === undefined) {
      return `${local.getUTCMonth() + 1}/${local.getUTCDate()}/${local.getUTCFullYear()}`;
    }
    const pad = (n: number) => (this.opts.hour === '2-digit' ? String(n).padStart(2, '0') : String(n));
    if (this.twelveHour()) return `${pad(h % 12 || 12)}:${mm} ${h < 12 ? 'AM' : 'PM'}`;
    return `${pad(h)}:${mm}`;
  }

  resolvedOptions(): { locale: string; timeZone: string; calendar: string; numberingSystem: string } {
    return { locale: this.locale, timeZone: this.zone, calendar: 'gregory', numberingSystem: 'latn' };
  }
}

const intl = {
  NumberFormat,
  PluralRules,
  DateTimeFormat,
  getCanonicalLocales(locales?: unknown): string[] {
    const list = Array.isArray(locales) ? locales : locales === undefined ? [] : [locales];
    return [...new Set(list.map((l) => canonical(String(l))))];
  },
  supportedValuesOf(key: string): string[] {
    if (key === 'timeZone') return Object.keys(ZONES);
    throw new RangeError(`Invalid key : ${key}`);
  },
};

if (typeof (globalThis as { Intl?: unknown }).Intl === 'undefined') {
  (globalThis as { Intl?: unknown }).Intl = intl;
  // Number#toLocaleString as Node's, with Intl's rules.
  Object.defineProperty(Number.prototype, 'toLocaleString', {
    configurable: true,
    writable: true,
    value(this: number, locales?: unknown, opts?: NumberOptions) {
      return new NumberFormat(locales, opts).format(Number(this));
    },
  });
}

export default intl;
