import type { AudioClip } from "../../stores/clip.store";
import type { StemName } from "../stem-separation/chunkEngine";

/** Canvas stem order, top to bottom, for a selection's first landing. */
export const PAD_STEMS = ["drums", "bass", "other", "vocals"] as const satisfies readonly StemName[];

export const PAD_STRIP = 45;
export const PAD_COLUMN = 180;
export const PAD_LANE = 45;
export const PAD_LANES = 8;
export const PAD_COLUMNS = 48;

export type CarriedClip = {
  sourceClipId: string;
  stem: StemName;
  startTime: number;
  sectionId: string;
  fraction: number;
  startRatio: number;
  endRatio: number;
};

/** Whole bars fill a column. Halves and quarters take half and a quarter of it. */
export function clipSpan(startTime: number, endTime: number, sectionStart: number, sectionEnd: number) {
  const duration = sectionEnd - sectionStart;
  if (duration <= 0) return { fraction: 1, startRatio: 0, endRatio: 1 };

  const startRatio = Math.min(1, Math.max(0, (startTime - sectionStart) / duration));
  const endRatio = Math.min(1, Math.max(startRatio, (endTime - sectionStart) / duration));
  const quarters = Math.min(4, Math.max(1, Math.round((endRatio - startRatio) * 4)));
  return { fraction: quarters / 4, startRatio, endRatio };
}

export function carryClip(clip: AudioClip, sectionStart: number, sectionEnd: number): CarriedClip {
  const span = clipSpan(clip.startTime, clip.endTime, sectionStart, sectionEnd);
  return {
    sourceClipId: clip.id,
    stem: clip.stem,
    startTime: clip.startTime,
    sectionId: clip.sectionId,
    ...span,
  };
}

/**
 * A selected bar brings every selected bar, drums first, then bass, other,
 * and vocals. Bars from the same stem keep song order. A bar that is not
 * selected is carried on its own.
 */
export function clipsToCarry(
  clipId: string,
  clips: Readonly<Record<string, AudioClip>>,
  selection: Readonly<Record<StemName, readonly string[]>>,
): AudioClip[] {
  const clip = clips[clipId];
  if (!clip?.active) return [];
  if (!selection[clip.stem].includes(clipId)) return [clip];

  return PAD_STEMS
    .flatMap((stem) => selection[stem].map((id) => clips[id]).filter((item): item is AudioClip => Boolean(item?.active)))
    .sort((a, b) => {
      const stem = PAD_STEMS.indexOf(a.stem) - PAD_STEMS.indexOf(b.stem);
      if (stem !== 0) return stem;
      return a.startTime - b.startTime;
    });
}

export function columnAt(x: number) {
  return Math.max(0, Math.min(PAD_COLUMNS - 1, Math.floor((x - PAD_STRIP) / PAD_COLUMN)));
}

export function laneAt(y: number, lanes = PAD_LANES) {
  return Math.max(0, Math.min(lanes - 1, Math.floor(y / PAD_LANE)));
}

/** The stack stays inside the lanes, with the first clip on top. */
export function stackLanes(count: number, lane: number, lanes = PAD_LANES) {
  const used = Math.min(count, lanes);
  const start = Math.max(0, Math.min(lane, lanes - used));
  return Array.from({ length: used }, (_, index) => start + index);
}
