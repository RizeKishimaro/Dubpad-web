import { expect, test } from "@playwright/test";

import { selectSynchronizedPlaybackGroup } from "../src/features/audio-engine/playbackGroup";
import {
  audibleStateForSchedule,
  describeSourceSchedule,
  planSharedGroupStart,
  reducePlaybackLifecycle,
  sameSharedStart,
} from "../src/features/audio-engine/playbackLifecycle";

test("a future source.start is scheduled, not playing", () => {
  expect(audibleStateForSchedule(706.9793333333333, 696.5973333333334)).toBe("scheduled");
  const diagnostic = describeSourceSchedule({
    scheduledContextTime: 706.9793333333333,
    audioContextCurrentTime: 696.5973333333334,
    sourceOffsetSeconds: 0,
    timelinePositionAtStart: 85.18085416666666,
    actualTimelinePositionNow: 74.82885416666667,
    generation: 4,
    state: "scheduled",
    scheduleDelaySeconds: 10.352,
  });
  expect(diagnostic.state).toBe("scheduled");
  expect(diagnostic.actualStartedContextTime).toBeNull();
  expect(diagnostic.remainingUntilStartSeconds).toBeCloseTo(10.382, 2);
  expect(diagnostic.transportMappingErrorMs).toBeNull();
  expect(diagnostic.scheduledDelaySeconds).toBe(10.352);
});

test("a source becomes playing only when the AudioContext reaches the scheduled time", () => {
  expect(audibleStateForSchedule(10, 9.999)).toBe("scheduled");
  expect(audibleStateForSchedule(10, 10)).toBe("playing");
  const playing = describeSourceSchedule({
    scheduledContextTime: 10,
    audioContextCurrentTime: 10.25,
    sourceOffsetSeconds: 1.5,
    timelinePositionAtStart: 85.180854,
    actualTimelinePositionNow: 85.430854,
    generation: 4,
    state: "playing",
    scheduleDelaySeconds: 0,
  });
  expect(playing.actualStartedContextTime).toBe(10);
  expect(playing.expectedTimelinePositionNow).toBeCloseTo(85.430854, 5);
  expect(playing.transportMappingErrorMs).toBeCloseTo(0, 4);
});

test("cancellation before the scheduled start never becomes playing", () => {
  const scheduled = reducePlaybackLifecycle(null, { state: "scheduled", generation: 2 });
  const cancelled = reducePlaybackLifecycle(scheduled, { state: "cancelled", generation: 2 });
  const lateStart = reducePlaybackLifecycle(cancelled, { state: "playing", generation: 2 });
  expect(cancelled?.state).toBe("cancelled");
  expect(lateStart?.state).toBe("cancelled");
  const stopped = reducePlaybackLifecycle(
    { state: "scheduled", generation: 3 },
    { state: "stopped", generation: 4 },
  );
  const stalePlaying = reducePlaybackLifecycle(stopped, { state: "playing", generation: 3 });
  expect(stalePlaying).toEqual({ state: "stopped", generation: 4 });
});

test("a stale callback from an older generation cannot change current state", () => {
  const current = reducePlaybackLifecycle(null, { state: "playing", generation: 5 });
  expect(reducePlaybackLifecycle(current, { state: "ended", generation: 4 })).toEqual(current);
  expect(reducePlaybackLifecycle(current, { state: "stopped", generation: 5 })?.state).toBe("stopped");
});

test("overlapping clips in different sections share one AudioContext anchor", () => {
  const masterTimelinePosition = 21.18085416666666;
  const group = selectSynchronizedPlaybackGroup([
    { id: "drums:a", sectionId: "section-a", startTime: 21.18085416666666, endTime: 30 },
    { id: "other:b", sectionId: "section-b", startTime: 22, endTime: 28 },
    { id: "bass:a", sectionId: "section-a", startTime: 83.18085416666666, endTime: 90 },
  ], masterTimelinePosition);
  const afterBothLoads = planSharedGroupStart(692.9793333333333, 692.9793333333333);
  const laterIndependentSection = planSharedGroupStart(696.5);
  expect(laterIndependentSection).not.toBe(afterBothLoads);
  const scheduled = sameSharedStart(group.decisions, afterBothLoads);
  expect(scheduled.map((item) => item.candidateClipId).sort()).toEqual(["drums:a", "other:b"]);
  expect(new Set(scheduled.map((item) => item.anchor)).size).toBe(1);
  expect(scheduled.find((item) => item.candidateClipId === "other:b")?.scheduledContextTime)
    .toBeCloseTo(afterBothLoads + (22 - masterTimelinePosition), 6);
});

test("a non-overlapping later clip keeps its timeline start and a buffer wait does not move the clock", () => {
  const position = 21.1809;
  const before = selectSynchronizedPlaybackGroup([
    { id: "drums", sectionId: "a", startTime: 21.1809, endTime: 25.1809 },
    { id: "bass", sectionId: "b", startTime: 83.1809, endTime: 88 },
  ], position);
  const afterBufferWait = selectSynchronizedPlaybackGroup([
    { id: "drums", sectionId: "a", startTime: 21.1809, endTime: 25.1809 },
    { id: "bass", sectionId: "b", startTime: 83.1809, endTime: 88 },
  ], position);
  expect(before.included.map((clip) => clip.id)).toEqual(["drums"]);
  expect(afterBufferWait.reference).toEqual(before.reference);
  expect(afterBufferWait.decisions.find((decision) => decision.candidateClipId === "bass"))
    .toMatchObject({ schedulingDecision: "exclude-no-overlap", expectedTimelinePosition: null });
  expect(planSharedGroupStart(100, 100.05)).toBe(100.05);
});

test("pause, stop, and restart replace scheduled state without accepting the old generation", () => {
  let state = reducePlaybackLifecycle(null, { state: "scheduled", generation: 1 });
  state = reducePlaybackLifecycle(state, { state: "stopped", generation: 2 });
  expect(reducePlaybackLifecycle(state, { state: "playing", generation: 1 })?.state).toBe("stopped");
  state = reducePlaybackLifecycle(state, { state: "scheduled", generation: 3 });
  expect(state?.state).toBe("scheduled");
  state = reducePlaybackLifecycle(state, { state: "stopped", generation: 4 });
  expect(state).toEqual({ state: "stopped", generation: 4 });
});
