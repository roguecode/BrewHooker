/** One opening and closing of the tap, on the pretend scale. */
export interface FakePour {
  /** When the tap opened and closed, ms. */
  start: number;
  end: number;
  g: number;
  /** What was in the keg before it, g. */
  before: number;
}

/** A platform's settings for how pours are counted, as the firmware names them. */
export interface PourRules {
  pourMin: number;
  purgeMax: number;
  /** s. */
  purgeGap: number;
  /** ml. */
  drinkMax: number;
  density: number;
}

/** A pour, once it's known what it was. */
export interface PourSaid {
  /** g run off to purge the line just before it. */
  purged: number;
  /** A small one that topped up the drink before it. */
  topUp: boolean;
  /** It starts a drink, rather than being more of the last one. */
  another: boolean;
  /** When its drink began, ms. */
  drink: number;
}

export interface FakeDrinksHost {
  rules(): PourRules;
  /** `now` (ms) is when it was decided: a small one waits to see what follows. */
  pour(p: FakePour, said: PourSaid, now: number): void;
  purge(p: FakePour): void;
}

const MAX_WAITING = 6;
const ABOUT_EVEN_MS = 2000;

/**
 * Which of a keg's pours were one drink, by the rules of the firmware's src/events.cpp ("Pours" in its docs/kegs.md).
 * It only knows the time it's told, so tests can say when.
 */
export class FakeDrinks {
  private drink: { began: number; end: number; g: number } | null = null;
  /** Small pours, waiting to see what follows. */
  private waiting: FakePour[] = [];

  constructor(private readonly host: FakeDrinksHost) {}

  /** When it could next say something, if nothing more is poured, ms. */
  get due(): number | null {
    return this.waiting.length ? this.waiting.at(-1)!.end + this.gap : null;
  }

  private get gap(): number {
    return this.host.rules().purgeGap * 1000;
  }

  add(p: FakePour): void {
    const { pourMin, purgeMax, drinkMax, density } = this.host.rules();
    this.settle(p.start);
    if (purgeMax > 0 && p.g <= purgeMax) {
      if (this.waiting.length === MAX_WAITING) this.finishWaiting(p.end);
      this.waiting.push(p);
      return;
    }
    if (p.g < pourMin) return;
    const small = this.waiting;
    const soon = this.isSoon(small[0] ?? p);
    const total = (this.drink?.g ?? 0) + p.g + small.reduce((sum, x) => sum + x.g, 0);
    const joins = soon && total <= drinkMax * density;
    const withLast = joins ? small.length : soon ? this.split(p) : 0;
    this.waiting = [];
    let purged = 0;
    small.forEach((x, i) => {
      if (i < withLast) return this.say(x, { purged: 0, joins: true, topUp: true }, p.end);
      this.host.purge(x);
      purged += x.g;
    });
    this.say(p, { purged, joins, topUp: false }, p.end);
  }

  /** Nothing more had been poured by `now`. */
  settle(now: number): void {
    if (this.due !== null && now > this.due) this.finishWaiting(now);
  }

  /** What's on the platform changes: whatever comes next is another drink. */
  finish(now: number): void {
    this.finishWaiting(now);
    this.drink = null;
  }

  private isSoon(p: FakePour): boolean {
    return this.drink !== null && p.start - this.drink.end <= this.gap;
  }

  /** Nothing followed: they topped up the drink just before them, or the first was a taster. */
  private finishWaiting(now: number): void {
    const small = this.waiting;
    this.waiting = [];
    let joins = small.length > 0 && this.isSoon(small[0]!);
    for (const p of small) {
      if (p.g < this.host.rules().pourMin) continue;
      this.say(p, { purged: 0, joins, topUp: joins }, now);
      joins = true;
    }
  }

  /**
   * How many of those waiting go with the last drink, when `p` starts another: the longest wait is where one ended and
   * the other began, and the later one when it's about even.
   */
  private split(p: FakePour): number {
    const all = [...this.waiting, p];
    const waits = all.map((x, i) => x.start - (i ? all[i - 1]!.end : this.drink!.end));
    const longest = Math.max(...waits);
    let at = waits.length - 1;
    while (at > 0 && waits[at]! < longest - ABOUT_EVEN_MS) at--;
    return at;
  }

  private say(p: FakePour, how: { purged: number; joins: boolean; topUp: boolean }, now: number): void {
    if (!how.joins || !this.drink) this.drink = { began: p.start, end: p.end, g: 0 };
    this.drink.g += p.g;
    this.drink.end = p.end;
    this.host.pour(p, { purged: how.purged, topUp: how.topUp, another: !how.joins, drink: this.drink.began }, now);
  }
}
