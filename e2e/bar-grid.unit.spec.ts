import { expect, test } from "@playwright/test";

import {
  buildBarGrid,
  lastRepeatBefore,
  loopLength,
  nextBarLine,
  repeatIndexAt,
  repeatStart,
} from "../src/features/audio-engine/barGrid";

const RATE = 44_100;

/** Bars measured on "Disclosure - Whats In Your Head": a 50,298-sample lead-in,
 * 171 bars of 85,354 or 85,355 samples, then a short tail. */
function disclosureBars() {
  const bars = [{ startSample: 0, endSample: 50_298 }];
  const anchor = 50_298;
  const exact = (14_645_976 - anchor) / 171;
  for (let index = 0; index < 171; index++) {
    bars.push({
      startSample: anchor + Math.round(index * exact),
      endSample: anchor + Math.round((index + 1) * exact),
    });
  }
  bars.push({ startSample: 14_645_976, endSample: 14_688_256 });
  return bars;
}

const samples = (seconds: number) => seconds * RATE;

test("master bar comes from bar 2 to the last bar, ignoring the lead-in and tail", () => {
  const bars = disclosureBars();
  const grid = buildBarGrid(bars, RATE)!;
  expect(grid.anchor).toBe(50_298 / RATE);
  expect(samples(grid.barLength)).toBeCloseTo((14_645_976 - 50_298) / 171, 6);
  const lengths = bars.slice(1, -1).map((bar) => bar.endSample - bar.startSample);
  expect(new Set(lengths)).toEqual(new Set([85_354, 85_355]));
  for (const length of lengths) expect(Math.abs(length - samples(grid.barLength))).toBeLessThan(1);
});

test("too few bars gives no grid", () => {
  expect(buildBarGrid([{ startSample: 0, endSample: 10 }, { startSample: 10, endSample: 20 }], RATE)).toBeNull();
  expect(buildBarGrid(disclosureBars(), 0)).toBeNull();
});

test("next bar line is the start of the next bar, later or exactly now", () => {
  const grid = buildBarGrid(disclosureBars(), RATE)!;
  const L = grid.barLength;
  const bar10 = grid.anchor + 8 * L;
  expect(nextBarLine(grid, bar10)).toBeCloseTo(bar10, 12);
  expect(nextBarLine(grid, bar10 + 0.001)).toBeCloseTo(bar10 + L, 12);
  expect(nextBarLine(grid, bar10 + L - 0.001)).toBeCloseTo(bar10 + L, 12);
  // The lead must push a too-close bar line to the following one.
  expect(nextBarLine(grid, bar10 - 0.01, 0.03)).toBeCloseTo(bar10 + L, 12);
  // The grid carries on before bar 2 and past the end of the song.
  expect(nextBarLine(grid, 0.2)).toBeCloseTo(grid.anchor, 12);
  expect(nextBarLine(grid, 400)).toBeGreaterThanOrEqual(400);
  expect(nextBarLine(grid, 400)).toBeLessThan(400 + L);
});

test("every piece loops on its exact share of the master bar", () => {
  const grid = buildBarGrid(disclosureBars(), RATE)!;
  const L = grid.barLength;
  // Real clip lengths are whole samples, 1 sample or so off the exact share.
  const own = (share: number, offBySamples: number) => share * L + offBySamples / RATE;
  expect(loopLength(grid, own(1, -0.84))).toBeCloseTo(L, 12);
  expect(loopLength(grid, own(1, 0.16))).toBeCloseTo(L, 12);
  expect(loopLength(grid, own(3 / 4, -1))).toBeCloseTo(3 * L / 4, 12);
  expect(loopLength(grid, own(1 / 2, 1))).toBeCloseTo(L / 2, 12);
  expect(loopLength(grid, own(1 / 4, -1))).toBeCloseTo(L / 4, 12);
  // 2-bar, 4-bar and beat sizes, and their pieces.
  expect(loopLength(grid, own(2, 1))).toBeCloseTo(2 * L, 12);
  expect(loopLength(grid, own(4, -2))).toBeCloseTo(4 * L, 12);
  expect(loopLength(grid, own(1 / 4, 3))).toBeCloseTo(L / 4, 12);
  expect(loopLength(grid, own(1 / 8, 1))).toBeCloseTo(L / 8, 12);
  // The 10-second size is not on bar lines: it keeps its own length.
  expect(loopLength(grid, 10.000_02, false)).toBe(10.000_02);
});

test("all 8 bar layouts add up to exactly one master bar", () => {
  const grid = buildBarGrid(disclosureBars(), RATE)!;
  const L = grid.barLength;
  const sizes: Record<string, number> = { W: 1, T: 3 / 4, H: 1 / 2, Q: 1 / 4 };
  for (const layout of ["W", "HH", "HQQ", "QQH", "QHQ", "QQQQ", "TQ", "QT"]) {
    const total = [...layout].reduce((sum, piece) => sum + loopLength(grid, sizes[piece] * L + 1 / RATE), 0);
    expect(total, layout).toBeCloseTo(L, 12);
  }
});

test("repeats are computed from the start with no build-up over 10,000 repeats", () => {
  const grid = buildBarGrid(disclosureBars(), RATE)!;
  const L = grid.barLength;
  const start = grid.anchor + 40 * L;
  let accumulated = start;
  for (let index = 0; index < 10_000; index++) accumulated += L;
  const computed = repeatStart(start, L, 10_000);
  // The computed start is exact to well under a sample; adding up is not needed.
  expect(Math.abs(samples(computed - (start + 10_000 * L)))).toBeLessThan(1e-3);
  expect(Math.abs(samples(accumulated - computed))).toBeLessThan(1);
  // A position inside repeat 9,999 maps back to it.
  expect(repeatIndexAt(start, L, computed - L / 2)).toBe(9_999);
  expect(repeatIndexAt(start, L, start - 0.001)).toBe(-1);
});

test("the queue reaches at least 2 seconds ahead for every piece size", () => {
  const grid = buildBarGrid(disclosureBars(), RATE)!;
  const L = grid.barLength;
  for (const share of [1 / 8, 1 / 4, 1 / 2, 3 / 4, 1, 2, 4]) {
    const length = loopLength(grid, share * L);
    const start = 100;
    const now = start + 0.3 * length;
    const last = lastRepeatBefore(start, length, now + 2);
    // The repeat after the last queued one starts at or beyond the horizon.
    expect(repeatStart(start, length, last + 1)).toBeGreaterThanOrEqual(now + 2 - 1e-9);
    expect(repeatStart(start, length, last)).toBeLessThan(now + 2);
  }
});
