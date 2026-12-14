/**
 * Group play: a list of bars and pieces played one after another on one stem.
 *
 * Each bar or piece is one item of the group. How an item joins on depends on
 * its Loop button:
 * - Loop: it starts as soon as the item before it ends, with no gap.
 * - Wait (>|): it plays at its own place in the bar, so it waits for the next
 *   bar where that place is still to come.
 * Every length is a share of one master bar, so the group stays on the master
 * beat clock even when it drifts off the bar lines.
 *
 * All times are master-timeline seconds.
 */

/** A bar line this close to a cut point counts as on it. */
export const BAR_LINE_TOLERANCE_SECONDS = 0.001;

export type BarListRow = { id: string; startSample: number };

/** A bar or piece the group can play: its clip id, its bar and its place in the song. */
export type BarListPiece = { id: string; sectionId: string; startTime: number };

/**
 * The bars and pieces of a group in song order: unknown and repeated ids are
 * dropped, and so are pieces of the song's first and last rows (shorter than
 * a master bar).
 */
export function orderGroupPieces(
  clipIds: readonly string[],
  pieces: readonly BarListPiece[],
  sections: readonly BarListRow[],
): string[] {
  const ordered = sections.slice().sort((left, right) => left.startSample - right.startSample);
  if (ordered.length < 3) return [];
  const playableRows = new Set(ordered.slice(1, -1).map((row) => row.id));
  const wanted = new Set(clipIds);
  return pieces
    .filter((piece) => wanted.has(piece.id) && playableRows.has(piece.sectionId))
    .sort((left, right) => left.startTime - right.startTime)
    .map((piece) => piece.id);
}

/**
 * The ids starting from `firstId` (the one pressed), the rest following in
 * song order and wrapping round. Unchanged if `firstId` is not in the list.
 */
export function startAt(ids: readonly string[], firstId: string): string[] {
  const index = ids.indexOf(firstId);
  return index <= 0 ? [...ids] : [...ids.slice(index), ...ids.slice(0, index)];
}

/** One item of a group, as the timing sees it. */
export type SequenceItem = {
  /** How long it lasts: its share of a master bar. */
  length: number;
  /** Its place in its bar: how far after the bar line it starts. */
  offset: number;
  /** Wait (>|) instead of Loop. */
  wait: boolean;
};

/** One play of one item: the `index`-th play of the group, of item `item`. */
export type SequenceEvent = { index: number; item: number; start: number };

/**
 * When an item starts if the one before it ends at `after`. Loop: straight
 * away. Wait: at its own place in the first bar where that place is not
 * before `after`. Bar lines are `barAnchor + k * barLength`.
 */
export function itemStart(after: number, item: SequenceItem, barAnchor: number, barLength: number): number {
  if (!item.wait) return after;
  const bars = Math.ceil((after - barAnchor - item.offset) / barLength - 1e-9);
  return barAnchor + item.offset + bars * barLength;
}

/** The group's first play: item 0, joining on at bar line `barLine`. */
export function firstEvent(items: readonly SequenceItem[], barLine: number, barLength: number): SequenceEvent {
  return { index: 0, item: 0, start: itemStart(barLine, items[0], barLine, barLength) };
}

/** The play after `event`: the next item, wrapping round to the first. */
export function followingEvent(
  items: readonly SequenceItem[],
  event: SequenceEvent,
  barAnchor: number,
  barLength: number,
): SequenceEvent {
  const item = (event.item + 1) % items.length;
  const after = event.start + items[event.item].length;
  return { index: event.index + 1, item, start: itemStart(after, items[item], barAnchor, barLength) };
}

/**
 * Last play to hear after Stop at `position`: the one sounding finishes and
 * nothing after it plays. Between plays (a Wait gap) or before the first one,
 * nothing more plays: the result is the last play already over, or -1.
 */
export function stopIndex(
  events: readonly SequenceEvent[],
  items: readonly SequenceItem[],
  position: number,
): number {
  let last = -1;
  for (const event of events) {
    if (event.start <= position + 1e-9) last = Math.max(last, event.index);
    if (event.start <= position && position < event.start + items[event.item].length) return event.index;
  }
  return last;
}
