import type { PlaybackGroupDecision } from "./playbackGroup";

export type AudibleSourceState = "scheduled" | "playing";

/** `source.start(futureTime)` is scheduled until the AudioContext clock reaches it. */
export function audibleStateForSchedule(
  scheduledContextTime: number,
  audioContextCurrentTime: number,
): AudibleSourceState {
  return audioContextCurrentTime + 1e-4 >= scheduledContextTime ? "playing" : "scheduled";
}

export type PlaybackLifecycleState =
  | "idle" | "loading" | "scheduled" | "playing" | "buffering" | "extending"
  | "stalled" | "stopped" | "ended" | "failed" | "cancelled";

export type PlaybackLifecycleSnapshot = {
  state: PlaybackLifecycleState;
  generation: number;
};

/**
 * Ignore events from an older playback generation so a late source callback
 * cannot overwrite the current clip state.
 */
export function reducePlaybackLifecycle(
  current: PlaybackLifecycleSnapshot | null,
  event: { state: PlaybackLifecycleState; generation: number },
): PlaybackLifecycleSnapshot | null {
  if (current && event.generation < current.generation) return current;
  const closed = current && event.generation === current.generation &&
    (current.state === "stopped" || current.state === "cancelled" ||
      current.state === "ended" || current.state === "failed") &&
    (event.state === "playing" || event.state === "scheduled");
  if (closed) return current;
  return { state: event.state, generation: event.generation };
}

export type SourceScheduleDiagnostic = {
  scheduledContextTime: number;
  actualStartedContextTime: number | null;
  audioContextCurrentTime: number;
  scheduledDelaySeconds: number;
  remainingUntilStartSeconds: number;
  sourceOffsetSeconds: number;
  timelinePositionAtStart: number;
  expectedTimelinePositionNow: number;
  actualTimelinePositionNow: number;
  transportMappingErrorMs: number | null;
  generation: number;
  state: PlaybackLifecycleState;
};

export function describeSourceSchedule(input: {
  scheduledContextTime: number;
  audioContextCurrentTime: number;
  sourceOffsetSeconds: number;
  timelinePositionAtStart: number;
  actualTimelinePositionNow: number;
  generation: number;
  state: PlaybackLifecycleState;
  scheduleDelaySeconds: number;
}): SourceScheduleDiagnostic {
  const started = input.state === "playing" || input.state === "extending";
  const elapsed = started
    ? Math.max(0, input.audioContextCurrentTime - input.scheduledContextTime)
    : 0;
  const expectedTimelinePositionNow = input.timelinePositionAtStart + elapsed;
  return {
    scheduledContextTime: input.scheduledContextTime,
    actualStartedContextTime: started ? input.scheduledContextTime : null,
    audioContextCurrentTime: input.audioContextCurrentTime,
    scheduledDelaySeconds: input.scheduleDelaySeconds,
    remainingUntilStartSeconds: Math.max(0, input.scheduledContextTime - input.audioContextCurrentTime),
    sourceOffsetSeconds: input.sourceOffsetSeconds,
    timelinePositionAtStart: input.timelinePositionAtStart,
    expectedTimelinePositionNow,
    actualTimelinePositionNow: input.actualTimelinePositionNow,
    transportMappingErrorMs: started
      ? (input.actualTimelinePositionNow - expectedTimelinePositionNow) * 1000
      : null,
    generation: input.generation,
    state: input.state,
  };
}

/** One AudioContext anchor for every clip in a synchronized group. */
export function planSharedGroupStart(
  audioContextCurrentTime: number,
  requestedStartAt?: number,
  leadSeconds = 0.05,
): number {
  return Math.max(requestedStartAt ?? 0, audioContextCurrentTime + leadSeconds);
}

export function sameSharedStart(decisions: readonly PlaybackGroupDecision[], sharedStartAt: number) {
  return decisions
    .filter((decision) => decision.schedulingDecision === "reference" || decision.schedulingDecision === "include")
    .map((decision) => ({
      candidateClipId: decision.candidateClipId,
      sectionId: decision.sectionId,
      scheduledContextTime: sharedStartAt + Math.max(
        0,
        (decision.expectedTimelinePosition ?? sharedStartAt) - (decision.masterTimelinePosition),
      ),
      anchor: sharedStartAt,
    }));
}
