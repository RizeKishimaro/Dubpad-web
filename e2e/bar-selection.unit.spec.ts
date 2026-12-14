import { expect, test } from "@playwright/test";

import {
  barClickAction,
  boxSelection,
  clearAllBarSelections,
  dropFromBarSelection,
  getBarSelectionState,
  isMacPlatform,
  isSelectableBarRow,
  isSelectModifierPressed,
  piecesCoveredByBox,
  replaceStemSelection,
  subscribeBarSelection,
  toggleBarSelection,
  type SelectionPiece,
} from "../src/stores/selection.store";
import {
  autoScrollStep,
  boxReachesColumn,
  firstColumnReached,
} from "../src/features/song-canvas/hooks/useBarSelectionDrag";

const ROW = 45;
const WIDTH = 180;
const ALL = { left: -10, right: WIDTH + 10 };

/**
 * The selectable bars and pieces of one column (the song's first and last
 * rows, and rows with no bar, are never passed in): whole bars in rows 1 and
 * 4, row 3 cut in half.
 */
const pieces: SelectionPiece[] = [
  { clipId: "bar-2", row: 1, left: 0, right: 1 },
  { clipId: "bar-4:right", row: 3, left: 0.5, right: 1 },
  { clipId: "bar-4:left", row: 3, left: 0, right: 0.5 },
  { clipId: "bar-5", row: 4, left: 0, right: 1 },
];
const area = (top: number, bottom: number, left = ALL.left, right = ALL.right) => ({ top, bottom, left, right });

// The store is shared module state, so these tests run one at a time.
test.describe.configure({ mode: "serial" });

test.beforeEach(() => {
  clearAllBarSelections();
});

test("a box selects every bar and piece it covers, top to bottom, left to right", () => {
  // From the middle of bar 2 down into bar 5.
  expect(piecesCoveredByBox(pieces, area(ROW + 20, 4 * ROW + 10), ROW, WIDTH))
    .toEqual(["bar-2", "bar-4:left", "bar-4:right", "bar-5"]);
});

test("a box drawn upwards or leftwards selects the same", () => {
  expect(piecesCoveredByBox(pieces, area(4 * ROW + 10, ROW + 20, ALL.right, ALL.left), ROW, WIDTH))
    .toEqual(["bar-2", "bar-4:left", "bar-4:right", "bar-5"]);
});

test("a box over only the right half of a cut bar selects only that half", () => {
  expect(piecesCoveredByBox(pieces, area(3 * ROW + 10, 3 * ROW + 30, 120, 170), ROW, WIDTH))
    .toEqual(["bar-4:right"]);
  expect(piecesCoveredByBox(pieces, area(3 * ROW + 10, 3 * ROW + 30, 10, 60), ROW, WIDTH))
    .toEqual(["bar-4:left"]);
  // A box on the right of the column still covers the right halves of whole bars.
  expect(piecesCoveredByBox(pieces, area(ROW + 10, 4 * ROW + 30, 120, 170), ROW, WIDTH))
    .toEqual(["bar-2", "bar-4:right", "bar-5"]);
});

test("a piece is selected as soon as the box reaches it, and not on its cut line", () => {
  // The right half starts 1px right of the cut at 90px.
  expect(piecesCoveredByBox(pieces, area(3 * ROW + 10, 3 * ROW + 30, 60, 91), ROW, WIDTH)).toEqual(["bar-4:left"]);
  expect(piecesCoveredByBox(pieces, area(3 * ROW + 10, 3 * ROW + 30, 60, 92), ROW, WIDTH))
    .toEqual(["bar-4:left", "bar-4:right"]);
  // Bar 4 starts 1px below its grid line at 3 * 45.
  expect(piecesCoveredByBox(pieces, area(ROW + 20, 3 * ROW + 1), ROW, WIDTH)).toEqual(["bar-2"]);
});

test("a box that only touches a grid line covers nothing", () => {
  expect(piecesCoveredByBox(pieces, area(4 * ROW, 4 * ROW), ROW, WIDTH)).toEqual([]);
});

test("rows with nothing selectable are skipped", () => {
  expect(piecesCoveredByBox(pieces, area(-100, 10 * ROW), ROW, WIDTH))
    .toEqual(["bar-2", "bar-4:left", "bar-4:right", "bar-5"]);
  expect(piecesCoveredByBox(pieces, area(2 * ROW + 5, 2 * ROW + 30), ROW, WIDTH)).toEqual([]);
});

test("a Cmd/Ctrl drag adds what the box covers, and takes out what was already selected", () => {
  // Bar 2 picked first, then a box over the right half of bar 4 and bar 5.
  expect(boxSelection(["bar-2"], ["bar-4:right", "bar-5"])).toEqual(["bar-2", "bar-4:right", "bar-5"]);
  // A box back over bar 5: it comes out; bar 2 stays.
  expect(boxSelection(["bar-2", "bar-5"], ["bar-5"])).toEqual(["bar-2"]);
  // A box over a selected and an unselected one: each flips.
  expect(boxSelection(["bar-2", "bar-5"], ["bar-4:left", "bar-5"])).toEqual(["bar-2", "bar-4:left"]);
  // The box pulled back off everything: what was selected before stays.
  expect(boxSelection(["bar-2"], [])).toEqual(["bar-2"]);
  // A plain drag keeps nothing.
  expect(boxSelection([], ["bar-5"])).toEqual(["bar-5"]);
});

test("a cut or linked bar or piece leaves the selection; other stems keep theirs", () => {
  replaceStemSelection("drums", ["bar-2", "bar-4:left", "bar-4:right"]);
  replaceStemSelection("bass", ["bar-4:left"]);
  dropFromBarSelection("drums", ["bar-4:left", "bar-4:right"]);
  expect(getBarSelectionState().drums).toEqual(["bar-2"]);
  expect(getBarSelectionState().bass).toEqual(["bar-4:left"]);
});

test("only the bars between the first and last can be selected", () => {
  expect(isSelectableBarRow(0, 6)).toBe(false);
  expect(isSelectableBarRow(1, 6)).toBe(true);
  expect(isSelectableBarRow(4, 6)).toBe(true);
  expect(isSelectableBarRow(5, 6)).toBe(false);
  expect(isSelectableBarRow(0, 2)).toBe(false);
  expect(isSelectableBarRow(1, 2)).toBe(false);
});

test("Cmd selects on a Mac, Ctrl on Windows and Linux", () => {
  expect(isMacPlatform("MacIntel")).toBe(true);
  expect(isMacPlatform("macOS")).toBe(true);
  expect(isMacPlatform("Win32")).toBe(false);
  expect(isMacPlatform("Windows")).toBe(false);
  expect(isMacPlatform("Linux x86_64")).toBe(false);

  expect(isSelectModifierPressed({ metaKey: true, ctrlKey: false }, true)).toBe(true);
  // Ctrl+Click on a Mac is a right-click, so it never selects.
  expect(isSelectModifierPressed({ metaKey: false, ctrlKey: true }, true)).toBe(false);
  expect(isSelectModifierPressed({ metaKey: false, ctrlKey: true }, false)).toBe(true);
  expect(isSelectModifierPressed({ metaKey: true, ctrlKey: false }, false)).toBe(false);
  expect(isSelectModifierPressed({ metaKey: false, ctrlKey: false }, false)).toBe(false);
});

test("a new drag replaces that stem's selection and leaves the other stems alone", () => {
  replaceStemSelection("drums", ["bar-2", "bar-4"]);
  replaceStemSelection("bass", ["bar-5"]);
  replaceStemSelection("drums", ["bar-5"]);

  expect(getBarSelectionState().drums).toEqual(["bar-5"]);
  expect(getBarSelectionState().bass).toEqual(["bar-5"]);
  expect(getBarSelectionState().other).toEqual([]);
});

test("Cmd/Ctrl+Click adds a bar, and doing it again takes it out", () => {
  toggleBarSelection("drums", "bar-2");
  toggleBarSelection("drums", "bar-4");
  toggleBarSelection("bass", "bar-2");
  expect(getBarSelectionState().drums).toEqual(["bar-2", "bar-4"]);

  toggleBarSelection("drums", "bar-2");
  expect(getBarSelectionState().drums).toEqual(["bar-4"]);
  expect(getBarSelectionState().bass).toEqual(["bar-2"]);
});

test("clearing empties every stem's selection", () => {
  replaceStemSelection("drums", ["bar-2"]);
  replaceStemSelection("vocals", ["bar-4"]);
  clearAllBarSelections();

  const selection = getBarSelectionState();
  expect([selection.drums, selection.bass, selection.other, selection.vocals]).toEqual([[], [], [], []]);
});

test("a drag that covers the same bars doesn't notify listeners again", () => {
  let updates = 0;
  const unsubscribe = subscribeBarSelection(() => updates++);

  replaceStemSelection("drums", ["bar-2"]);
  replaceStemSelection("drums", ["bar-2"]);
  clearAllBarSelections();
  clearAllBarSelections();
  unsubscribe();

  expect(updates).toBe(2);
});

test("dragging near or past the visible edge scrolls, faster the further out", () => {
  const top = 100;
  const bottom = 700;

  expect(autoScrollStep(400, top, bottom)).toBe(0);
  expect(autoScrollStep(top + 30, top, bottom)).toBe(0);
  expect(autoScrollStep(top + 10, top, bottom)).toBeLessThan(0);
  expect(autoScrollStep(bottom - 10, top, bottom)).toBeGreaterThan(0);
  expect(Math.abs(autoScrollStep(top - 200, top, bottom))).toBeGreaterThan(Math.abs(autoScrollStep(top + 10, top, bottom)));
  expect(autoScrollStep(bottom + 500, top, bottom)).toBe(20);
  expect(autoScrollStep(top - 500, top, bottom)).toBe(-20);
});

/** Four 180px stem columns with 45px gaps, rows from 0 to 900. */
const columns = [0, 225, 450, 675].map((left) => ({ left, right: left + 180, top: 0, bottom: 900 }));
const box = (left: number, right: number, top = 100, bottom = 300) => ({ left, right, top, bottom });

test("a drag that starts in a gap locks onto the first column the box reaches", () => {
  // Starts in the gap between drums (0-180) and bass (225-405).
  expect(firstColumnReached(columns, box(190, 200), 190)).toBeNull();
  expect(firstColumnReached(columns, box(190, 226), 190)).toBe(1);
  expect(firstColumnReached(columns, box(170, 190), 190)).toBe(0);
});

test("a fast drag across several columns locks onto the one nearest its start", () => {
  // Starts left of drums and jumps straight past bass in one move.
  expect(firstColumnReached(columns, box(-40, 500), -40)).toBe(0);
  // Starts right of vocals and jumps leftwards past other.
  expect(firstColumnReached(columns, box(400, 900), 900)).toBe(3);
});

test("a box only reaches a column when it overlaps it", () => {
  const bass = columns[1];
  expect(boxReachesColumn(bass, box(225, 225))).toBe(true);
  expect(boxReachesColumn(bass, box(405, 420))).toBe(false);
  expect(boxReachesColumn(bass, box(404, 420))).toBe(true);
  expect(boxReachesColumn(bass, box(190, 224))).toBe(false);
  // Below the last row.
  expect(boxReachesColumn(bass, box(190, 300, 950, 1000))).toBe(false);
});

test("a plain click selects only that bar, Cmd/Ctrl+Click adds or removes it", () => {
  const keys = (held: Partial<Record<"metaKey" | "ctrlKey" | "shiftKey" | "altKey", boolean>>) => ({
    metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...held,
  });

  // Mac
  expect(barClickAction(keys({}), true)).toBe("select");
  expect(barClickAction(keys({ metaKey: true }), true)).toBe("toggle");
  expect(barClickAction(keys({ ctrlKey: true }), true)).toBe("none");
  expect(barClickAction(keys({ shiftKey: true }), true)).toBe("none");
  expect(barClickAction(keys({ altKey: true }), true)).toBe("none");
  // Windows and Linux
  expect(barClickAction(keys({}), false)).toBe("select");
  expect(barClickAction(keys({ ctrlKey: true }), false)).toBe("toggle");
  expect(barClickAction(keys({ metaKey: true }), false)).toBe("none");
});

test("a plain click replaces that stem's selection and leaves the other stems alone", () => {
  replaceStemSelection("drums", ["bar-2", "bar-4"]);
  replaceStemSelection("bass", ["bar-5"]);

  // What a plain click on drums bar 5 does.
  replaceStemSelection("drums", ["bar-5"]);

  expect(getBarSelectionState().drums).toEqual(["bar-5"]);
  expect(getBarSelectionState().bass).toEqual(["bar-5"]);
});
