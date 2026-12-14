/**
 * Master bar grid for pad playback.
 *
 * Built from the song's detected bars (the same downbeats the clips are cut
 * from). The first and last bars are ignored: they often hold a lead-in or a
 * tail. Every bar between them is treated as exactly one master bar, so loops
 * repeat on an exact, shared length and never drift apart.
 *
 * All positions are master-timeline seconds.
 */

export type BarGridBar = { startSample: number; endSample: number };

export type BarGrid = {
  /** Start of bar 2: the first bar of the main part. */
  anchor: number;
  /** One master bar in seconds, kept to the fraction of a sample. */
  barLength: number;
  sampleRate: number;
};

/** Pieces snap to this fraction of a bar (a sixteenth of a beat in 4/4). */
const SHARE_STEP_PER_BAR = 64;

export function buildBarGrid(bars: readonly BarGridBar[], sampleRate: number): BarGrid | null {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return null;
  const ordered = bars.slice().sort((left, right) => left.startSample - right.startSample);
  // Bar 1 and the last bar are excluded, so at least one main-part bar needs
  // both of its edges: bar 2 and the last bar's start.
  if (ordered.length < 3) return null;
  const mainBarCount = ordered.length - 2;
  const firstMainStart = ordered[1].startSample;
  const lastBarStart = ordered[ordered.length - 1].startSample;
  const barSamples = (lastBarStart - firstMainStart) / mainBarCount;
  if (!Number.isFinite(barSamples) || barSamples <= 0) return null;
  return {
    anchor: firstMainStart / sampleRate,
    barLength: barSamples / sampleRate,
    sampleRate,
  };
}

/**
 * First bar line at or after `position + minimumLead`. The grid carries on
 * before bar 2 and past the end of the song.
 */
export function nextBarLine(grid: BarGrid, position: number, minimumLead = 0): number {
  const earliest = position + minimumLead;
  const bars = Math.ceil((earliest - grid.anchor) / grid.barLength - 1e-9);
  return grid.anchor + bars * grid.barLength;
}

/**
 * A piece's loop length: its own length as an exact share of the master bar,
 * snapped to a 64th of a bar. A whole bar is exactly one master bar; halves and
 * quarters are exactly L/2 and L/4; 2- and 4-bar clips are exactly 2L and 4L.
 * Pass `snap: false` for clips not cut on bar lines (the 10-second size).
 */
export function loopLength(grid: BarGrid, ownLength: number, snap = true): number {
  if (!snap) return ownLength;
  const steps = Math.max(1, Math.round((ownLength / grid.barLength) * SHARE_STEP_PER_BAR));
  return (steps / SHARE_STEP_PER_BAR) * grid.barLength;
}

/**
 * A piece's place in its bar, from `share` (0 to 1, how far across its bar it
 * starts), snapped like `loopLength` so halves and quarters land exactly on
 * L/2 and L/4.
 */
export function placeInBar(grid: BarGrid, share: number): number {
  const steps = Math.min(SHARE_STEP_PER_BAR - 1, Math.max(0, Math.round(share * SHARE_STEP_PER_BAR)));
  return (steps / SHARE_STEP_PER_BAR) * grid.barLength;
}

/** Start of repeat `index`, computed from the start, never accumulated. */
export function repeatStart(start: number, length: number, index: number): number {
  return start + index * length;
}

/** Index of the repeat playing at `position` (negative before the start). */
export function repeatIndexAt(start: number, length: number, position: number): number {
  return Math.floor((position - start) / length + 1e-9);
}

/** Last repeat index that begins before `until` (the queue horizon). */
export function lastRepeatBefore(start: number, length: number, until: number): number {
  return Math.ceil((until - start) / length - 1e-9) - 1;
}
