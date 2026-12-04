/**
 * Which test sent a request. The proxy knows the worker slot (one port per slot) and the time; the reporter knows when
 * each test ran in each slot (startTime and duration, both measured in the worker). Within one slot tests run one at a
 * time, so time decides, except near a test boundary, where a request is left unattributed rather than guessed.
 */

export interface TestWindow {
  id: string;
  slot: number;
  start: number;
  end: number;
}

export type Strategy = 'window' | 'latest-started';

export type Attribution =
  | { test: string }
  | { test?: undefined; reason: string; /** Tests the request may belong to: they become INCONCLUSIVE, never NOT_EXERCISED. */ near: string[] };

export interface AttributionOptions {
  strategy: Strategy;
  /** Requests closer than this to any test's start or end in the slot are unattributed. */
  marginMs: number;
}

export const DEFAULT_ATTRIBUTION: AttributionOptions = { strategy: 'latest-started', marginMs: 10 };

export function attribute(t: number, slot: number, windows: readonly TestWindow[], { strategy, marginMs }: AttributionOptions): Attribution {
  const inSlot = windows.filter(w => w.slot === slot).sort((a, b) => a.start - b.start);
  if (inSlot.length === 0) return { reason: 'no test ran in this worker slot', near: [] };
  const close = inSlot.filter(w => Math.abs(t - w.start) < marginMs || Math.abs(t - w.end) < marginMs);
  if (close.length) {
    const near = new Set(close.map(w => w.id));
    // The test that was running just before also may own it.
    const before = inSlot.filter(w => w.start <= t).at(-1);
    if (before) near.add(before.id);
    return { reason: `within ${marginMs} ms of a test boundary`, near: [...near] };
  }
  const latest = inSlot.filter(w => w.start <= t).at(-1);
  if (!latest) return { reason: 'before the first test in this worker slot', near: [inSlot[0]!.id] };
  if (t <= latest.end) return { test: latest.id };
  if (strategy === 'latest-started') return { test: latest.id };
  const next = inSlot.find(w => w.start > t);
  return { reason: 'between tests in this worker slot', near: [latest.id, ...(next ? [next.id] : [])] };
}
