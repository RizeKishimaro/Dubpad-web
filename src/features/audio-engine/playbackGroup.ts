/** Look-ahead used to decide which clip is due on the shared master clock. */
export const PLAYBACK_GROUP_LOOKAHEAD_SECONDS = 3;
/** Adjacent clip boundaries within 1 ms count as continuous. */
export const PLAYBACK_GROUP_BOUNDARY_TOLERANCE_SECONDS = 0.001;

export type PlaybackGroupClip = {
  id: string;
  sectionId: string;
  startTime: number;
  endTime: number;
};

export type PlaybackSchedulingDecision =
  | "reference"
  | "include"
  | "exclude-no-overlap"
  | "exclude-not-due"
  | "exclude-already-playing";

export type PlaybackGroupDecision = {
  masterTimelinePosition: number;
  referenceClipId: string | null;
  referenceClipStart: number | null;
  referenceClipEnd: number | null;
  candidateClipId: string;
  candidateClipStart: number;
  candidateClipEnd: number;
  intervalOverlap: boolean;
  sectionId: string;
  schedulingDecision: PlaybackSchedulingDecision;
  scheduledContextTime: number | null;
  expectedTimelinePosition: number | null;
};

export type PlaybackGroupSelection = {
  reference: PlaybackGroupClip | null;
  decisions: PlaybackGroupDecision[];
  /** Clips that should be scheduled from this selection. */
  included: PlaybackGroupClip[];
};

function overlaps(left: PlaybackGroupClip, right: PlaybackGroupClip): boolean {
  const tolerance = PLAYBACK_GROUP_BOUNDARY_TOLERANCE_SECONDS;
  return left.startTime <= right.endTime + tolerance &&
    left.endTime >= right.startTime - tolerance;
}

/**
 * The clip that is actually starting (or the most specific clip already
 * sounding) defines the synchronized group. Song duration and section
 * membership do not.
 */
export function selectSynchronizedPlaybackGroup(
  clips: readonly PlaybackGroupClip[],
  masterTimelinePosition: number,
  alreadyPlaying: ReadonlySet<string> = new Set(),
): PlaybackGroupSelection {
  const due = clips.filter((clip) =>
    clip.endTime > masterTimelinePosition &&
    clip.startTime <= masterTimelinePosition + PLAYBACK_GROUP_LOOKAHEAD_SECONDS
  );
  const justStarting = due.filter((clip) =>
    clip.startTime >= masterTimelinePosition - PLAYBACK_GROUP_BOUNDARY_TOLERANCE_SECONDS
  );
  const pool = justStarting.length > 0 ? justStarting : due;
  const reference = pool.slice().sort((left, right) => {
    const byStart = justStarting.length > 0
      ? left.startTime - right.startTime
      : right.startTime - left.startTime;
    return byStart || left.id.localeCompare(right.id);
  })[0] ?? null;

  const decisions = clips.map((clip): PlaybackGroupDecision => {
    const intervalOverlap = reference !== null && overlaps(clip, reference);
    let schedulingDecision: PlaybackSchedulingDecision;
    if (!reference || clip.endTime <= masterTimelinePosition) {
      schedulingDecision = "exclude-not-due";
    } else if (alreadyPlaying.has(clip.id)) {
      schedulingDecision = "exclude-already-playing";
    } else if (clip.id === reference.id) {
      schedulingDecision = "reference";
    } else if (!intervalOverlap) {
      schedulingDecision = "exclude-no-overlap";
    } else {
      schedulingDecision = "include";
    }
    const included = schedulingDecision === "reference" || schedulingDecision === "include";
    return {
      masterTimelinePosition,
      referenceClipId: reference?.id ?? null,
      referenceClipStart: reference?.startTime ?? null,
      referenceClipEnd: reference?.endTime ?? null,
      candidateClipId: clip.id,
      candidateClipStart: clip.startTime,
      candidateClipEnd: clip.endTime,
      intervalOverlap,
      sectionId: clip.sectionId,
      schedulingDecision,
      scheduledContextTime: null,
      expectedTimelinePosition: included
        ? Math.max(masterTimelinePosition, clip.startTime)
        : null,
    };
  });

  const includedIds = new Set(
    decisions
      .filter((decision) =>
        decision.schedulingDecision === "reference" || decision.schedulingDecision === "include")
      .map((decision) => decision.candidateClipId),
  );

  return {
    reference,
    decisions,
    included: clips.filter((clip) => includedIds.has(clip.id)),
  };
}
