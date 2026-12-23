import { drinkOf, type ScaleEvent } from '@rapthooker/shared';

/** Something a scale noticed: an event, or a drink with every pour it took. */
export interface ScaleEntry {
  key: string;
  /** When it happened, or the drink began, ms. */
  at: number;
  /** The event, or a drink's pours, oldest first. */
  events: ScaleEvent[];
}

const started = (e: ScaleEvent): number => (typeof e.data.started === 'number' ? e.data.started * 1000 : e.at);

/**
 * What a scale noticed, newest first, with a drink's pours together. The scale says which go together (it has the rules
 * for it): ones from firmware that doesn't are left on their own.
 */
export function entriesOf(events: readonly ScaleEvent[]): ScaleEntry[] {
  const entries: ScaleEntry[] = [];
  const drinks = new Map<number, ScaleEntry>();
  for (const e of events) {
    const drink = drinkOf(e);
    const had = drink === null ? undefined : drinks.get(drink);
    if (had) {
      had.events.push(e);
      continue;
    }
    const entry = { key: drink === null ? `e${e.id}` : `d${drink}`, at: drink === null ? e.at : drink * 1000, events: [e] };
    if (drink !== null) drinks.set(drink, entry);
    entries.push(entry);
  }
  for (const d of drinks.values()) d.events.sort((a, b) => started(a) - started(b) || a.id - b.id);
  return entries.sort((a, b) => b.at - a.at || b.events[0]!.id - a.events[0]!.id);
}
