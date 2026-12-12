import { useSyncExternalStore } from "react";

import type { StemName } from "../features/stem-separation/chunkEngine";

/**
 * Group play bar selection.
 *
 * Each stem holds its own selection: the section ids of the bars picked in
 * that stem's column. A bar is selected whole, so cutting or linking its
 * pieces never changes the selection. Selecting never touches playback.
 */
export type BarSelectionState = Readonly<Record<StemName, readonly string[]>>;

const EMPTY_SELECTION: BarSelectionState = {
  drums: [],
  bass: [],
  other: [],
  vocals: [],
};

let state: BarSelectionState = EMPTY_SELECTION;

type Listener = () => void;
const listeners = new Set<Listener>();

function setState(next: BarSelectionState) {
  state = next;
  listeners.forEach((listener) => listener());
}

export function getBarSelectionState() {
  return state;
}

export function subscribeBarSelection(listener: Listener) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/**
 * Whether one bar is selected. Each selected-bar ring subscribes on its own,
 * so a selection change only redraws the rings that change, not the grid.
 */
export function useIsBarSelected(stem: StemName, sectionId: string) {
  const isSelected = () => state[stem].includes(sectionId);

  return useSyncExternalStore(subscribeBarSelection, isSelected, isSelected);
}

function sameIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** A new drag makes a new selection for that stem; other stems keep theirs. */
export function replaceStemSelection(stem: StemName, sectionIds: readonly string[]) {
  if (sameIds(state[stem], sectionIds)) return;

  setState({ ...state, [stem]: [...sectionIds] });
}

/** Cmd/Ctrl+Click: add the bar to its stem's selection, or take it out. */
export function toggleBarSelection(stem: StemName, sectionId: string) {
  const current = state[stem];
  const next = current.includes(sectionId)
    ? current.filter((id) => id !== sectionId)
    : [...current, sectionId];

  setState({ ...state, [stem]: next });
}

/** A plain click on the empty grid clears every stem's selection. */
export function clearAllBarSelections() {
  const hasSelection = Object.values(state).some((ids) => ids.length > 0);
  if (!hasSelection) return;

  setState(EMPTY_SELECTION);
}

/**
 * The first and last bar of the song can't be selected.
 * `rowIndex` counts from 0; `barCount` is the number of bars in the song.
 */
export function isSelectableBarRow(rowIndex: number, barCount: number) {
  return rowIndex > 0 && rowIndex < barCount - 1;
}

/** One row of a stem column, as the drag box sees it. */
export type SelectionRow = {
  /** The bar's section id, or null when this stem has no bar in the row. */
  sectionId: string | null;
  selectable: boolean;
};

/**
 * The selectable bars a drag box covers, top to bottom.
 *
 * `boxTop` and `boxBottom` are measured from the top of the column. Each bar
 * sits 1px below its row's grid line and fills the rest of the row, so a box
 * that only touches a grid line covers no bar.
 */
export function barsCoveredByBox(
  rows: readonly SelectionRow[],
  boxTop: number,
  boxBottom: number,
  rowHeight: number,
): string[] {
  const top = Math.min(boxTop, boxBottom);
  const bottom = Math.max(boxTop, boxBottom);
  const covered: string[] = [];

  rows.forEach((row, index) => {
    if (!row.sectionId || !row.selectable) return;

    const barTop = index * rowHeight + 1;
    const barBottom = (index + 1) * rowHeight;

    if (top < barBottom && bottom > barTop) covered.push(row.sectionId);
  });

  return covered;
}

/** The platform string the browser reports, read when it's needed. */
export function readPlatform(): string {
  const browser = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };

  return browser.userAgentData?.platform || browser.platform || "";
}

export function isMacPlatform(platform: string) {
  return /mac/i.test(platform);
}

/**
 * Cmd on a Mac, Ctrl on Windows and Linux. On a Mac, Ctrl+Click is a
 * right-click, so it never counts.
 */
export function isSelectModifierPressed(
  keys: { metaKey: boolean; ctrlKey: boolean },
  isMac: boolean,
) {
  return isMac ? keys.metaKey : keys.ctrlKey;
}

/**
 * What a click on a bar does to its stem's selection. A plain click selects
 * only that bar, Cmd/Ctrl+Click adds or removes it, and a click with any
 * other key held (Ctrl on a Mac is a right-click) leaves the selection alone.
 */
export function barClickAction(
  keys: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  isMac: boolean,
): "select" | "toggle" | "none" {
  if (isSelectModifierPressed(keys, isMac)) return "toggle";
  if (keys.metaKey || keys.ctrlKey || keys.shiftKey || keys.altKey) return "none";
  return "select";
}
