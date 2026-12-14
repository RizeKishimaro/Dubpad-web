import { useSyncExternalStore } from "react";

import type { StemName } from "../features/stem-separation/chunkEngine";

/**
 * Group play selection.
 *
 * Each stem holds its own selection: the clip ids of the bars and pieces
 * picked in that stem's column. A bar that isn't cut is one clip; a cut bar's
 * pieces are selected one by one. Cutting or linking a selected clip takes it
 * out of the selection. Selecting never touches playback.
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
 * Whether one bar or piece is selected. Each ring subscribes on its own, so a
 * selection change only redraws the rings that change, not the grid.
 */
export function useIsClipSelected(stem: StemName, clipId: string) {
  const isSelected = () => state[stem].includes(clipId);

  return useSyncExternalStore(subscribeBarSelection, isSelected, isSelected);
}

function sameIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** A new drag makes a new selection for that stem; other stems keep theirs. */
export function replaceStemSelection(stem: StemName, clipIds: readonly string[]) {
  if (sameIds(state[stem], clipIds)) return;

  setState({ ...state, [stem]: [...clipIds] });
}

/**
 * What a drag box selects in its stem. A plain drag (nothing kept): what it
 * covers. A Cmd/Ctrl drag works like Cmd/Ctrl+Click on each bar or piece it
 * covers: one already selected when the drag started is taken out, one that
 * wasn't is added.
 */
export function boxSelection(kept: readonly string[], covered: readonly string[]) {
  return [
    ...kept.filter((clipId) => !covered.includes(clipId)),
    ...covered.filter((clipId) => !kept.includes(clipId)),
  ];
}

/** Cmd/Ctrl+Click: add the bar or piece to its stem's selection, or take it out. */
export function toggleBarSelection(stem: StemName, clipId: string) {
  const current = state[stem];
  const next = current.includes(clipId)
    ? current.filter((id) => id !== clipId)
    : [...current, clipId];

  setState({ ...state, [stem]: next });
}

/** A clip that was cut or linked is gone: take it out of its stem's selection. */
export function dropFromBarSelection(stem: StemName, clipIds: readonly string[]) {
  const next = state[stem].filter((id) => !clipIds.includes(id));
  if (next.length === state[stem].length) return;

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

/** One bar or piece of a stem column, as the drag box sees it. */
export type SelectionPiece = {
  clipId: string;
  /** Row of the column, counted from 0. */
  row: number;
  /** Where the piece starts and ends across its row, 0 to 1. */
  left: number;
  right: number;
};

/** The drag box, measured from the column's top-left corner. */
export type SelectionBox = { left: number; right: number; top: number; bottom: number };

/**
 * The bars and pieces a drag box covers, top to bottom, left to right. Only
 * pass pieces of selectable rows.
 *
 * Each tile sits 1px in from its row's top grid line and its own left edge,
 * so a box that only touches a grid line or a cut covers nothing there.
 */
export function piecesCoveredByBox(
  pieces: readonly SelectionPiece[],
  box: SelectionBox,
  rowHeight: number,
  columnWidth: number,
): string[] {
  const top = Math.min(box.top, box.bottom);
  const bottom = Math.max(box.top, box.bottom);
  const left = Math.min(box.left, box.right);
  const right = Math.max(box.left, box.right);

  return pieces
    .filter((piece) => {
      const tileTop = piece.row * rowHeight + 1;
      const tileBottom = (piece.row + 1) * rowHeight;
      const tileLeft = piece.left * columnWidth + 1;
      const tileRight = piece.right * columnWidth;

      return top < tileBottom && bottom > tileTop && left < tileRight && right > tileLeft;
    })
    .sort((a, b) => a.row - b.row || a.left - b.left)
    .map((piece) => piece.clipId);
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
