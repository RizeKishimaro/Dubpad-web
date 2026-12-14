import { expect, test } from "@playwright/test";

import { buildBarGrid, loopLength, placeInBar } from "../src/features/audio-engine/barGrid";
import {
  firstEvent,
  followingEvent,
  itemStart,
  orderGroupPieces,
  startAt,
  stopIndex,
  type SequenceEvent,
  type SequenceItem,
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

/** A whole bar, or a piece of one, of `row` (0 to 172), as the group sees it. */
function piece(row: number, id = `bar-${row}`, from = 0) {
  return { id, sectionId: `row-${row}`, startTime: (50_298 + (row - 1 + from) * BAR_SAMPLES) / RATE };
}

const LOOP = (share: number, place = 0): SequenceItem => ({ length: share * BAR, offset: place * BAR, wait: false });
const WAIT = (share: number, place = 0): SequenceItem => ({ length: share * BAR, offset: place * BAR, wait: true });

/** The first `count` plays of a group starting on bar line `barLine`: [item, start in bars from barLine]. */
function plays(items: SequenceItem[], count: number, barLine = 10 * BAR) {
  const out: Array<[number, number]> = [];
  let event = firstEvent(items, barLine, BAR);
  for (let k = 0; k < count; k++) {
    out.push([event.item, Math.round(((event.start - barLine) / BAR) * 1e6) / 1e6]);
    event = followingEvent(items, event, barLine, BAR);
  }
  return out;
}

test("a group plays its bars and pieces in song order, whatever order they were picked in", () => {
  const pieces = [piece(12), piece(5, "bar-5:right", 0.5), piece(9), piece(5, "bar-5:left")];
  expect(orderGroupPieces(["bar-12", "bar-5:right", "bar-9", "bar-5:left"], pieces, disclosureRows()))
    .toEqual(["bar-5:left", "bar-5:right", "bar-9", "bar-12"]);
});

test("pieces of the song's first and last rows, unknown ids and repeats are left out", () => {
  const pieces = [piece(0), piece(3), piece(172), piece(4)];
  expect(orderGroupPieces(["bar-0", "bar-3", "bar-3", "bar-172", "nope", "bar-4"], pieces, disclosureRows()))
    .toEqual(["bar-3", "bar-4"]);
  expect(orderGroupPieces(["bar-0", "bar-172"], pieces, disclosureRows())).toEqual([]);
  expect(orderGroupPieces(["a"], [{ id: "a", sectionId: "a", startTime: 0 }],
    [{ id: "a", startSample: 0 }, { id: "b", startSample: 10 }])).toEqual([]);
});

test("the one pressed plays first, then the rest in song order, wrapping round", () => {
  const ids = ["bar-5", "bar-6", "bar-7"];
  expect(startAt(ids, "bar-7")).toEqual(["bar-7", "bar-5", "bar-6"]);
  expect(startAt(ids, "bar-6")).toEqual(["bar-6", "bar-7", "bar-5"]);
  expect(startAt(ids, "bar-5")).toEqual(ids);
  expect(startAt(ids, "bar-99")).toEqual(ids);
});

test("whole bars on Loop play one after another, one bar each, and go round", () => {
  expect(plays([LOOP(1), LOOP(1), LOOP(1)], 7)).toEqual([[0, 0], [1, 1], [2, 2], [0, 3], [1, 4], [2, 5], [0, 6]]);
});

test("whole bars on Wait play the same as on Loop", () => {
  expect(plays([WAIT(1), LOOP(1), WAIT(1)], 7)).toEqual([[0, 0], [1, 1], [2, 2], [0, 3], [1, 4], [2, 5], [0, 6]]);
});

test("Sam's example, right half of bar 10 on Wait then bar 11: half a bar of silence, the half, then bar 11", () => {
  expect(plays([WAIT(0.5, 0.5), LOOP(1)], 5)).toEqual([[0, 0.5], [1, 1], [0, 2.5], [1, 3], [0, 4.5]]);
});

test("the same right half on Loop joins with no gap, so the group drifts off the bar lines", () => {
  expect(plays([LOOP(0.5, 0.5), LOOP(1)], 5)).toEqual([[0, 0], [1, 0.5], [0, 1.5], [1, 2], [0, 3]]);
});

test("a Wait piece whose place has gone by waits for the next bar", () => {
  // Left half on Wait after a quarter that ends half way through a bar: next bar.
  expect(plays([LOOP(1), LOOP(0.25, 0.25), WAIT(0.5, 0)], 4)).toEqual([[0, 0], [1, 1], [2, 2], [0, 2.5]]);
  // Right half on Wait right after it: its place (half way) is still to come in that bar.
  expect(plays([LOOP(0.25), WAIT(0.5, 0.5)], 4)).toEqual([[0, 0], [1, 0.5], [0, 1], [1, 1.5]]);
});

test("both halves of one bar on Loop play the bar back as it was", () => {
  expect(plays([LOOP(0.5, 0), LOOP(0.5, 0.5)], 4)).toEqual([[0, 0], [1, 0.5], [0, 1], [1, 1.5]]);
  expect(plays([WAIT(0.5, 0), WAIT(0.5, 0.5)], 4)).toEqual([[0, 0], [1, 0.5], [0, 1], [1, 1.5]]);
});

test("every play lands on the master beat, even after hours of quarters drifting", () => {
  const items = [LOOP(0.25, 0.75), LOOP(1), WAIT(0.5, 0.5), LOOP(0.25)];
  let event = firstEvent(items, 0, BAR);
  for (let k = 0; k < 40_000; k++) event = followingEvent(items, event, 0, BAR);
  // Each start is a whole number of quarter bars (beats) from the bar line.
  const beats = event.start / (BAR / 4);
  expect(Math.abs(beats - Math.round(beats))).toBeLessThan(1e-6);
});

test("Wait finds its place from any point in a bar", () => {
  const half = WAIT(0.5, 0.5);
  expect(itemStart(0, half, 0, BAR)).toBeCloseTo(0.5 * BAR, 9);
  expect(itemStart(0.5 * BAR, half, 0, BAR)).toBeCloseTo(0.5 * BAR, 9);
  expect(itemStart(0.5 * BAR + 0.001, half, 0, BAR)).toBeCloseTo(1.5 * BAR, 9);
  expect(itemStart(7.2 * BAR, LOOP(0.5, 0.5), 0, BAR)).toBeCloseTo(7.2 * BAR, 9);
});

test("Stop lets the one sounding finish; in a Wait gap or before the start nothing more plays", () => {
  const items = [WAIT(0.5, 0.5), LOOP(1)];
  const events: SequenceEvent[] = [];
  let event = firstEvent(items, 0, BAR);
  for (let k = 0; k < 4; k++) { events.push(event); event = followingEvent(items, event, 0, BAR); }
  // Plays: half at 0.5, bar at 1, half at 2.5, bar at 3.
  expect(stopIndex(events, items, 0.2 * BAR)).toBe(-1);
  expect(stopIndex(events, items, 0.7 * BAR)).toBe(0);
  expect(stopIndex(events, items, 1.5 * BAR)).toBe(1);
  // In the silent half bar before the second half: what has played is over.
  expect(stopIndex(events, items, 2.2 * BAR)).toBe(1);
  expect(stopIndex(events, items, 3.1 * BAR)).toBe(3);
});

test("pieces' lengths and places snap to exact shares of the master bar", () => {
  const bars = disclosureRows().map((row, index, all) => ({
    startSample: row.startSample, endSample: all[index + 1]?.startSample ?? row.startSample + BAR_SAMPLES,
  }));
  const grid = buildBarGrid(bars, RATE);
  expect(grid).not.toBeNull();
  if (!grid) return;
  expect(loopLength(grid, 0.5 * BAR + 0.0003)).toBeCloseTo(grid.barLength / 2, 12);
  expect(placeInBar(grid, 0.5)).toBeCloseTo(grid.barLength / 2, 12);
  expect(placeInBar(grid, 0.7501)).toBeCloseTo((3 * grid.barLength) / 4, 12);
  expect(placeInBar(grid, 0)).toBe(0);
  expect(placeInBar(grid, 0.9999)).toBeLessThan(grid.barLength);
});
