/**
 * Group play: a list of bars played one after another on one stem.
 *
 * Slot k of a group starts at `start + k * masterBar` (master-timeline
 * seconds), computed from the start, never added up, and plays one master bar.
 * Use `repeatStart` and `repeatIndexAt` from barGrid for slot times.
 */

/** A bar line this close to a cut point counts as on it. */
export const BAR_LINE_TOLERANCE_SECONDS = 0.001;

export type BarListRow = { id: string; startSample: number };

/**
 * The rows of a group in song order: unknown and repeated ids are dropped, and
 * so are the song's first and last rows (shorter than a master bar).
 */
export function orderGroupRows(
  sectionIds: readonly string[],
  sections: readonly BarListRow[],
): string[] {
  const ordered = sections.slice().sort((left, right) => left.startSample - right.startSample);
  if (ordered.length < 3) return [];
  const wanted = new Set(sectionIds);
  return ordered.slice(1, -1).filter((row) => wanted.has(row.id)).map((row) => row.id);
}

/**
 * The rows starting from `firstId` (the bar pressed), the rest following in
 * song order and wrapping round. Unchanged if `firstId` is not in the group.
 */
export function startRowsAt(rows: readonly string[], firstId: string): string[] {
  const index = rows.indexOf(firstId);
  return index <= 0 ? [...rows] : [...rows.slice(index), ...rows.slice(0, index)];
}

/** Which row of the group plays in `slot`, or -1 when nothing does. */
export function rowForSlot(slot: number, rowCount: number, loop: boolean): number {
  if (rowCount <= 0 || slot < 0 || !Number.isInteger(slot)) return -1;
  if (loop) return slot % rowCount;
  return slot < rowCount ? slot : -1;
}

/** Last slot that plays: Infinity while looping, the last row with Loop off. */
export function lastGroupSlot(rowCount: number, loop: boolean): number {
  return loop ? Infinity : rowCount - 1;
}

/**
 * Last slot to play after Stop at `playingSlot` (the slot playing now): that
 * slot finishes and nothing after it plays. Before the group has started,
 * nothing plays at all (the result is below `firstSlot`).
 */
export function stopSlot(playingSlot: number, firstSlot: number, lastSlot: number): number {
  if (playingSlot < firstSlot) return firstSlot - 1;
  return Math.min(lastSlot, playingSlot);
}
