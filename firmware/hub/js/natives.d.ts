/** What the hub's JavaScript engine (QuickJS on the ESP32) offers natively: see ../main/js_host.c. */
interface RhMemory {
  internalFree: number;
  internalLowest: number;
  psramFree: number;
  psramTotal: number;
  /** Bytes the engine has allocated. */
  engineUsed: number;
  engineObjects: number;
  /** The least the engine's task has had left of its stack, in bytes. */
  stackFree: number;
  /** Free bytes in the engine's own heap. */
  arenaFree: number;
}

interface RhTuning {
  /** New allocations go in the engine's own heap (true) or the system's PSRAM heap. */
  arena?: boolean;
  /** Bytes allocated before the engine looks for cycles to collect. */
  gcThreshold?: number;
}

interface RhNatives {
  /** 0 debug, 1 info, 2 warn, 3 error. */
  log(level: number, text: string): void;
  /** Milliseconds since the hub started, to the microsecond. */
  now(): number;
  /** Calls fn once, after ms. */
  setTimer(ms: number, fn: () => void): number;
  clearTimer(id: number): void;
  memory(): RhMemory;
  gc(): void;
  /** For measuring: changes how the engine allocates; returns the settings now. */
  tune(settings?: RhTuning): Required<RhTuning>;
}

// A global, so `var` (as in lib.dom.d.ts).
// eslint-disable-next-line no-var
declare var __rh: RhNatives;
