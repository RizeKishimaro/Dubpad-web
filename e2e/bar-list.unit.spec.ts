import { expect, test } from "@playwright/test";

import { repeatIndexAt, repeatStart } from "../src/features/audio-engine/barGrid";
import {
  lastGroupSlot,
  orderGroupRows,
  rowForSlot,
  startRowsAt,
  stopSlot,
} from "../src/features/audio-engine/barList";

const RATE = 44_100;
/** Master bar of "Disclosure - Whats In Your Head", in samples. */
const BAR_SAMPLES = (14_645_976 - 50_298) / 171;
const BAR = BAR_SAMPLES / RATE;

/** Rows like the song's: a lead-in row, 171 bars, a tail row. */
function disclosureRows() {
  const rows = [{ id: "row-0", startSample: 0 }];
  for (let index = 0; index < 171; index++) {
    rows.push({ id: `row-${index + 1}`, startSample: 50_298 + Math.round(index * BAR_SAMPLES) });
  }
  rows.push({ id: "row-172", startSample: 14_645_976 });
  return rows;
}

/** Rows played in slots 0..count-1. */
function playedRows(rows: string[], loop: boolean, count: number) {
  return Array.from({ length: count }, (_, slot) => rows[rowForSlot(slot, rows.length, loop)] ?? null);
}

test("a group plays its rows in song order, whatever order they were given in", () => {
  const rows = orderGroupRows(["row-12", "row-5", "row-9"], disclosureRows());
  expect(rows).toEqual(["row-5", "row-9", "row-12"]);
  expect(playedRows(rows, false, 4)).toEqual(["row-5", "row-9", "row-12", null]);
});

test("the song's first and last rows, unknown rows and repeats are left out", () => {
  const rows = orderGroupRows(["row-0", "row-3", "row-3", "row-172", "nope", "row-4"], disclosureRows());
  expect(rows).toEqual(["row-3", "row-4"]);
  expect(orderGroupRows(["row-0", "row-172"], disclosureRows())).toEqual([]);
  expect(orderGroupRows(["a"], [{ id: "a", startSample: 0 }, { id: "b", startSample: 10 }])).toEqual([]);
});

test("loop on goes back to the first row after the last", () => {
  const rows = ["row-20", "row-21", "row-22", "row-23"];
  expect(playedRows(rows, true, 10)).toEqual([
    "row-20", "row-21", "row-22", "row-23",
    "row-20", "row-21", "row-22", "row-23",
    "row-20", "row-21",
  ]);
  expect(lastGroupSlot(rows.length, true)).toBe(Infinity);
});

test("loop off plays through once and stops after the last row", () => {
  expect(lastGroupSlot(4, false)).toBe(3);
  expect(rowForSlot(3, 4, false)).toBe(3);
  expect(rowForSlot(4, 4, false)).toBe(-1);
  expect(rowForSlot(-1, 4, true)).toBe(-1);
});

test("each slot starts on its bar line and ends where the next starts", () => {
  const start = 50_298 / RATE + 7 * BAR;
  for (let slot = 0; slot < 62; slot++) {
    const slotStart = repeatStart(start, BAR, slot);
    const nextStart = repeatStart(start, BAR, slot + 1);
    // No gap and no overlap: one slot's end is the next slot's start.
    expect(Math.abs(slotStart + BAR - nextStart) * RATE).toBeLessThan(1e-6);
  }
});

test("no drift after 10,000 slots", () => {
  const start = 50_298 / RATE;
  const slot = 10_000;
  const computed = repeatStart(start, BAR, slot);
  const exact = (50_298 + slot * BAR_SAMPLES) / RATE;
  expect(Math.abs(computed - exact) * RATE).toBeLessThan(1e-3);
  expect(repeatIndexAt(start, BAR, computed)).toBe(slot);
});

test("Stop lets the slot playing finish and plays nothing after it", () => {
  // Looping group, slot 6 playing: it is the last.
  expect(stopSlot(6, 0, Infinity)).toBe(6);
  // Loop off and already past the last row: unchanged.
  expect(stopSlot(5, 0, 3)).toBe(3);
  // Stopped before the group's first bar line: nothing plays.
  expect(stopSlot(-1, 0, Infinity)).toBe(-1);
  // Resumed mid-group (first slot 4), stopped in slot 4.
  expect(stopSlot(4, 4, Infinity)).toBe(4);
});

test("3 drum bars and 2 bass bars go round on their own and line up every 6 bars", () => {
  const drums = ["row-30", "row-31", "row-32"];
  const bass = ["row-50", "row-51"];
  const start = 50_298 / RATE + 29 * BAR;
  for (let slot = 0; slot < 60; slot++) {
    // Both stems count slots from the same bar line.
    const drumsAt = repeatStart(start, BAR, slot);
    const bassAt = repeatStart(start, BAR, slot);
    expect(drumsAt).toBe(bassAt);
    const together = rowForSlot(slot, drums.length, true) === 0 && rowForSlot(slot, bass.length, true) === 0;
    expect(together).toBe(slot % 6 === 0);
  }
});

test("the bar playing is read from the clock position", () => {
  const rows = ["row-5", "row-9", "row-12"];
  const start = 50_298 / RATE + 4 * BAR;
  const at = (position: number) => {
    const slot = repeatIndexAt(start, BAR, position);
    const row = rowForSlot(slot, rows.length, true);
    return row < 0 ? null : rows[row];
  };
  expect(at(start - 0.001)).toBeNull();
  expect(at(start)).toBe("row-5");
  expect(at(start + 0.5 * BAR)).toBe("row-5");
  expect(at(start + BAR)).toBe("row-9");
  expect(at(start + 2.99 * BAR)).toBe("row-12");
  expect(at(start + 3 * BAR)).toBe("row-5");
  expect(at(start + 3000.5 * BAR)).toBe("row-5");
});

test("the pressed bar plays first, then the rest in song order, wrapping round", () => {
  const rows = ["row-5", "row-6", "row-7"];
  expect(startRowsAt(rows, "row-7")).toEqual(["row-7", "row-5", "row-6"]);
  expect(startRowsAt(rows, "row-6")).toEqual(["row-6", "row-7", "row-5"]);
  expect(startRowsAt(rows, "row-5")).toEqual(rows);
  expect(startRowsAt(rows, "row-99")).toEqual(rows);
});
