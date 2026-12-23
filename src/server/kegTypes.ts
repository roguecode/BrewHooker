import { randomUUID } from 'node:crypto';
import { KEG_TYPES, kegTypeInputSchema, type kegTypePatchSchema, type KegType } from '@rapthooker/shared';
import type { z } from 'zod';
import type { Store } from './db.js';
import { KegError } from './kegs.js';

type Input = z.output<typeof kegTypeInputSchema>;
type Patch = z.output<typeof kegTypePatchSchema>;

/** People's own types, as JSON: { types: [...] }. Versions from before them ignore it. */
export const KEG_TYPES_KEY = 'kegTypes';

/** Plenty, and small enough to send whole. */
const MAX_TYPES = 200;

/**
 * Types of keg and cylinder to pick from when kegging up on a scale: the common ones that come with BrewHooker, and
 * people's own. A keg keeps the values it was kegged up with, so changing or deleting a type changes no keg.
 */
export class KegTypeService {
  /** Told when one of people's own is added, changed or deleted here (not by a scale). */
  changed: () => void = () => undefined;

  constructor(private readonly store: Store) {}

  list(): KegType[] {
    return [...this.own(), ...KEG_TYPES.map((t) => ({ ...t }))];
  }

  create(input: Input): KegType {
    const all = this.read();
    if (all.length >= MAX_TYPES) throw new KegError('That’s as many types as the hub keeps: delete one first', 409);
    const type = { ...sized(input), id: randomUUID() };
    this.write([...all, type]);
    this.changed();
    return parse(type)!;
  }

  update(id: string, patch: Patch): KegType {
    const all = this.read();
    const i = all.findIndex((t) => t.id === id);
    const old = i < 0 ? null : parse(all[i]!);
    if (!old) throw this.missing(id);
    // Over what's saved, so what a newer version added to it stays.
    const next = { ...all[i], ...sized({ ...old, ...patch }) };
    this.write(all.with(i, next));
    this.changed();
    return parse(next)!;
  }

  delete(id: string): void {
    const all = this.read();
    if (!all.some((t) => t.id === id)) throw this.missing(id);
    this.write(all.filter((t) => t.id !== id));
    this.changed();
  }

  /** Takes what changed on a scale: types to save, with these ids, and ones to delete. Returns whether any did. */
  take(put: ReadonlyMap<string, Omit<KegType, 'id' | 'builtIn'>>, remove: readonly string[]): boolean {
    const had = this.read();
    // Ones the hub couldn't have (too small, say) stay with the scale.
    const fine = new Map([...put].flatMap(([id, t]) => (parse({ ...sized(t), id }) ? [[id, sized(t)] as const] : [])));
    const kept = had.filter((t) => !remove.includes(String(t.id))).map((t) => ({ ...t, ...fine.get(String(t.id)) }));
    const added = [...fine].filter(([id]) => !had.some((t) => t.id === id)).map(([id, t]) => ({ ...t, id }));
    const next = [...kept, ...added].slice(0, MAX_TYPES);
    if (JSON.stringify(next) === JSON.stringify(had)) return false;
    this.write(next);
    return true;
  }

  private missing(id: string): KegError {
    return KEG_TYPES.some((t) => t.id === id)
      ? new KegError("That one comes with BrewHooker, so it can't be changed: add your own", 409)
      : new KegError('Unknown type of keg', 404);
  }

  /** People's own. */
  own(): KegType[] {
    return this.read()
      .flatMap((t) => parse(t) ?? [])
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** What's saved, as it is (a newer version's may have more in it). */
  private saved(): Record<string, unknown> {
    try {
      const raw = JSON.parse(this.store.getMeta(KEG_TYPES_KEY) ?? '{}') as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
    } catch {
      // Unreadable: replaced by what's saved next.
    }
    return {};
  }

  private read(): Record<string, unknown>[] {
    const { types } = this.saved();
    return Array.isArray(types) ? types.filter((t): t is Record<string, unknown> => !!t && typeof t === 'object') : [];
  }

  private write(types: Record<string, unknown>[]): void {
    this.store.setMeta(KEG_TYPES_KEY, JSON.stringify({ ...this.saved(), types }));
  }
}

/** A keg's size is in litres, and a cylinder's in g. */
const sized = (t: Pick<KegType, 'kind' | 'name' | 'capacityL' | 'capacityG' | 'emptyG'>) => ({
  kind: t.kind,
  name: t.name,
  capacityL: t.kind === 'keg' ? t.capacityL : null,
  capacityG: t.kind === 'co2' ? t.capacityG : null,
  emptyG: t.emptyG,
});

function parse(raw: Record<string, unknown>): KegType | null {
  const parsed = kegTypeInputSchema.safeParse(raw);
  return parsed.success && typeof raw.id === 'string' ? { id: raw.id, ...sized(parsed.data), builtIn: false } : null;
}
