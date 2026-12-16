
import { useSyncExternalStore } from "react";

import type { StemName } from "../features/stem-separation/chunkEngine";
import type { SeparatedSection } from "../features/stem-separation/separationScheduler";

export type AudioClip = {
  id: string;
  stem: StemName;
  sectionId: string;
  sourceStartSample: number;
  sourceEndSample: number;
  startTime: number;
  endTime: number;
  parentClipId: string | null;
  childClipIds: string[];
  splitDepth: number;
  active: boolean;
  loopEnabled: boolean;
  /** A pad copy plays, cuts, and loops on its own. The song canvas never shows it. */
  padCopy?: boolean;
};

export type ClipState = {
  clips: Record<string, AudioClip>;
  selectedClipId: string | null;
};

let state: ClipState = {
  clips: {},
  selectedClipId: null,
};

type Listener = () => void;
const listeners = new Set<Listener>();

function emit() {
  listeners.forEach((listener) => listener());
}

function updateState(partial: Partial<ClipState>) {
  state = { ...state, ...partial };
  emit();
}

export function getClipState() {
  return state;
}

let padCopySeq = 1;

/** An independent pad bar. Same audio range as the canvas bar, different identity. */
export function clonePadClip(source: AudioClip): AudioClip {
  return {
    ...source,
    id: `pad-copy-${padCopySeq++}`,
    padCopy: true,
    parentClipId: null,
    childClipIds: [],
    active: true,
  };
}

/** Remove pad copies and any pieces they were cut into. Returns every removed id. */
export function removePadCopies(ids: readonly string[]): string[] {
  const clips = { ...state.clips };
  const removed: string[] = [];
  const walk = (id: string) => {
    const clip = clips[id];
    if (!clip?.padCopy) return;
    removed.push(id);
    for (const childId of clip.childClipIds) walk(childId);
    delete clips[id];
  };
  for (const id of ids) walk(id);
  if (!removed.length) return removed;
  updateState({
    clips,
    selectedClipId: removed.includes(state.selectedClipId ?? "") ? null : state.selectedClipId,
  });
  return removed;
}

export function addPadCopies(copies: readonly AudioClip[]) {
  if (!copies.length) return;
  const clips = { ...state.clips };
  for (const copy of copies) clips[copy.id] = copy;
  updateState({ clips });
}

export function subscribeClips(listener: Listener) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

export function useClipStore() {
  return useSyncExternalStore(
    subscribeClips,
    getClipState,
    getClipState,
  );
}

/**
 * Register each completed section as four independent stem clips.
 * Existing clips are preserved when additional sections arrive.
 */
export function registerSectionClips(
  section: SeparatedSection | (Omit<SeparatedSection, "stems"> & { stems?: SeparatedSection["stems"] }),
) {

  const clips = { ...state.clips };
  let changed = false;

  const stems: StemName[] = [
    "drums",
    "bass",
    "other",
    "vocals",
  ];

  for (const stem of stems) {
    const id = `${stem}:${section.id}`;

    if (clips[id]) continue;

    const channels = section.stems?.[stem];
    const frameLength = channels?.[0]?.length ?? section.endSample - section.startSample;
    if (frameLength <= 0) continue;

    clips[id] = {
      id,
      stem,
      sectionId: section.id,

      sourceStartSample: 0,
      sourceEndSample: frameLength,

      startTime: section.startTime,
      endTime: section.endTime,

      parentClipId: null,
      childClipIds: [],
      splitDepth: 0,

      active: true,
      // Clips loop by default; the clip's Loop button switches it off.
      loopEnabled: true,
    };

    changed = true;
  }

  if (changed) updateState({ clips });
}

/**
 * Select an individual clip.
 */
export function selectClip(clipId: string | null) {
  if (clipId && !state.clips[clipId]?.active) return;

  updateState({ selectedClipId: clipId });
}

/**
 * Allocate fresh child IDs when a clip is split, linked, and split again.
 * Recombined children remain in the store as inactive edit history.
 */
function createSplitIds(
  original: AudioClip,
  clips: Record<string, AudioClip>,
): { leftId: string; rightId: string } {
  const middleSample = original.sourceStartSample + Math.floor(
    (original.sourceEndSample - original.sourceStartSample) / 2,
  );
  const baseId = original.id + ":split:" + (original.splitDepth + 1) + ":" + middleSample;
  let splitId = baseId;
  let revision = 1;

  while (clips[splitId + ":left"] || clips[splitId + ":right"]) {
    splitId = baseId + ":" + revision++;
  }

  return { leftId: splitId + ":left", rightId: splitId + ":right" };
}
/**
 * Split a clip into two independent clips.
 *
 * The source audio is not copied or modified.
 * Both children reference different ranges of the same source.
 */
export function splitClip(clipId: string): string[] {
  const original = state.clips[clipId];

  if (!original?.active) return [];

  const sampleLength =
    original.sourceEndSample - original.sourceStartSample;

  if (sampleLength < 2) return [];

  const middleSample =
    original.sourceStartSample + Math.floor(sampleLength / 2);

  const timeRatio =
    (middleSample - original.sourceStartSample) / sampleLength;

  const middleTime =
    original.startTime +
    (original.endTime - original.startTime) * timeRatio;

  const { leftId, rightId } = createSplitIds(original, state.clips);

  const leftClip: AudioClip = {
    ...original,
    id: leftId,
    sourceEndSample: middleSample,
    endTime: middleTime,
    parentClipId: original.id,
    childClipIds: [],
    splitDepth: original.splitDepth + 1,
    active: true,
  };

  const rightClip: AudioClip = {
    ...original,
    id: rightId,
    sourceStartSample: middleSample,
    startTime: middleTime,
    parentClipId: original.id,
    childClipIds: [],
    splitDepth: original.splitDepth + 1,
    active: true,
  };

  const clips = {
    ...state.clips,

    [original.id]: {
      ...original,
      active: false,
      childClipIds: [leftId, rightId],
    },

    [leftId]: leftClip,
    [rightId]: rightClip,
  };

  updateState({
    clips,
    selectedClipId: original.padCopy ? state.selectedClipId : leftId,
  });

  return [leftId, rightId];
}

/**
 * Recombine two sibling clips into their previous parent clip.
 *
 * Only works when both children are active.
 */
export function linkClips(clipId: string): boolean {
  const clip = state.clips[clipId];

  if (!clip?.active || !clip.parentClipId) return false;

  const parent = state.clips[clip.parentClipId];

  if (!parent || parent.active) return false;

  const children = parent.childClipIds.map(
    (id) => state.clips[id],
  );

  if (
    children.length !== 2 ||
    children.some((child) => !child?.active)
  ) {
    return false;
  }

  const [left, right] = children;

  if (
    left.sourceEndSample !== right.sourceStartSample ||
    Math.abs(left.endTime - right.startTime) > 0.000001
  ) {
    return false;
  }

  const clips = { ...state.clips };

  clips[left.id] = {
    ...left,
    active: false,
  };

  clips[right.id] = {
    ...right,
    active: false,
  };

  clips[parent.id] = {
    ...parent,
    active: true,
    childClipIds: [],
  };

  updateState({
    clips,
    selectedClipId: parent.padCopy ? state.selectedClipId : parent.id,
  });

  return true;
}

/** Split every currently active clip at its midpoint in one store update. */
export function splitAllActiveClips(): number {
  const originals = Object.values(state.clips).filter((clip) => clip.active && !clip.padCopy);
  if (!originals.length) return 0;
  const clips = { ...state.clips };
  let splitCount = 0;
  for (const original of originals) {
    const sampleLength = original.sourceEndSample - original.sourceStartSample;
    if (sampleLength < 2) continue;
    const middleSample = original.sourceStartSample + Math.floor(sampleLength / 2);
    const timeRatio = (middleSample - original.sourceStartSample) / sampleLength;
    const middleTime = original.startTime + (original.endTime - original.startTime) * timeRatio;
    const { leftId, rightId } = createSplitIds(original, clips);
    clips[original.id] = { ...original, active: false, childClipIds: [leftId, rightId] };
    clips[leftId] = { ...original, id: leftId, sourceEndSample: middleSample, endTime: middleTime, parentClipId: original.id, childClipIds: [], splitDepth: original.splitDepth + 1, active: true };
    clips[rightId] = { ...original, id: rightId, sourceStartSample: middleSample, startTime: middleTime, parentClipId: original.id, childClipIds: [], splitDepth: original.splitDepth + 1, active: true };
    splitCount++;
  }
  if (splitCount) updateState({ clips, selectedClipId: null });
  return splitCount;
}

export function setClipLoop(
  clipId: string,
  enabled: boolean,
) {
  const clip = state.clips[clipId];

  if (!clip) return;

  updateState({
    clips: {
      ...state.clips,
      [clipId]: {
        ...clip,
        loopEnabled: enabled,
      },
    },
  });
}

/** Move an active clip while preserving its length and source sample range. */
export function setClipStartTime(clipId: string, startTime: number) {
  const clip = state.clips[clipId];
  if (!clip?.active || !Number.isFinite(startTime)) return;

  const duration = clip.endTime - clip.startTime;
  updateState({
    clips: {
      ...state.clips,
      [clipId]: {
        ...clip,
        startTime,
        endTime: startTime + duration,
      },
    },
  });
}

/**
 * Get active clips for a particular stem.
 */
export function getActiveClips(stem: StemName) {
  return Object.values(state.clips)
    .filter((clip) => clip.active && clip.stem === stem)
    .sort((a, b) => {
      if (a.startTime !== b.startTime) {
        return a.startTime - b.startTime;
      }

      return a.sourceStartSample - b.sourceStartSample;
    });
}

/**
 * Determine whether a clip can be recombined.
 */
export function canLinkClip(clipId: string): boolean {
  const clip = state.clips[clipId];

  if (!clip?.active || !clip.parentClipId) return false;

  const parent = state.clips[clip.parentClipId];

  if (!parent || parent.active) return false;

  return (
    parent.childClipIds.length === 2 &&
    parent.childClipIds.every(
      (id) => state.clips[id]?.active,
    )
  );
}

/**
 * Reset clip editing state.
 */
export function resetClips() {
  state = {
    clips: {},
    selectedClipId: null,
  };

  emit();
}

export function restoreClipSnapshot(clips: Record<string, AudioClip>) {
  state = { clips, selectedClipId: null };
  emit();
}
