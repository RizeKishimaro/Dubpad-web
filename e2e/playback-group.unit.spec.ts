import { expect, test } from "@playwright/test";

import { selectSynchronizedPlaybackGroup } from "../src/features/audio-engine/playbackGroup";

const section = "section-a";

test("identical stem intervals start together at the master position", () => {
  const group = selectSynchronizedPlaybackGroup([
    { id: "drums", sectionId: section, startTime: 21.1809, endTime: 25.1809 },
    { id: "bass", sectionId: section, startTime: 21.1809, endTime: 25.1809 },
  ], 21.1809);
  expect(group.reference?.id).toBe("bass");
  expect(group.included.map((clip) => clip.id).sort()).toEqual(["bass", "drums"]);
  expect(group.decisions.every((decision) => decision.expectedTimelinePosition === 21.1809)).toBe(true);
});

test("partially overlapping clips join the reference interval", () => {
  const group = selectSynchronizedPlaybackGroup([
    { id: "drums", sectionId: section, startTime: 10, endTime: 20 },
    { id: "bass", sectionId: section, startTime: 15, endTime: 25 },
  ], 10);
  expect(group.reference?.id).toBe("drums");
  expect(group.included.map((clip) => clip.id).sort()).toEqual(["bass", "drums"]);
  expect(group.decisions.find((decision) => decision.candidateClipId === "bass")).toMatchObject({
    intervalOverlap: true,
    schedulingDecision: "include",
    expectedTimelinePosition: 15,
  });
});

test("an adjacent clip keeps its own timeline position", () => {
  const group = selectSynchronizedPlaybackGroup([
    { id: "drums", sectionId: section, startTime: 10, endTime: 20 },
    { id: "bass", sectionId: section, startTime: 20, endTime: 30 },
  ], 10);
  const bass = group.decisions.find((decision) => decision.candidateClipId === "bass");
  expect(bass).toMatchObject({
    intervalOverlap: true,
    schedulingDecision: "include",
    expectedTimelinePosition: 20,
  });
});

test("a distant clip does not join the first playback group", () => {
  const group = selectSynchronizedPlaybackGroup([
    { id: "drums", sectionId: section, startTime: 21.1809, endTime: 25.1809 },
    { id: "bass", sectionId: section, startTime: 83.1809, endTime: 88 },
    { id: "bed", sectionId: section, startTime: 0, endTime: 200 },
  ], 21.1809);
  expect(group.reference?.id).toBe("drums");
  expect(group.included.map((clip) => clip.id).sort()).toEqual(["bed", "drums"]);
  expect(group.decisions.find((decision) => decision.candidateClipId === "bass")).toMatchObject({
    intervalOverlap: false,
    schedulingDecision: "exclude-no-overlap",
    expectedTimelinePosition: null,
  });
});

test("a genuinely later clip becomes the reference when the playhead reaches it", () => {
  const early = selectSynchronizedPlaybackGroup([
    { id: "drums", sectionId: section, startTime: 21.1809, endTime: 25.1809 },
    { id: "bass", sectionId: section, startTime: 83.1809, endTime: 88 },
  ], 21.1809);
  expect(early.included.map((clip) => clip.id)).toEqual(["drums"]);

  const later = selectSynchronizedPlaybackGroup([
    { id: "drums", sectionId: section, startTime: 21.1809, endTime: 25.1809 },
    { id: "bass", sectionId: section, startTime: 83.1809, endTime: 88 },
  ], 83.1809);
  expect(later.reference?.id).toBe("bass");
  expect(later.included.map((clip) => clip.id)).toEqual(["bass"]);
  expect(later.decisions.find((decision) => decision.candidateClipId === "bass")?.expectedTimelinePosition)
    .toBe(83.1809);
});

test("repeating selection after a buffer wait does not move the master position", () => {
  const clips = [
    { id: "drums", sectionId: section, startTime: 21.1809, endTime: 25.1809 },
    { id: "bass", sectionId: section, startTime: 21.1809, endTime: 25.1809 },
  ];
  const before = selectSynchronizedPlaybackGroup(clips, 21.1809);
  const after = selectSynchronizedPlaybackGroup(clips, 21.1809);
  expect(after.reference).toEqual(before.reference);
  expect(after.decisions.map((decision) => decision.expectedTimelinePosition))
    .toEqual(before.decisions.map((decision) => decision.expectedTimelinePosition));
  expect(after.decisions.every((decision) => decision.masterTimelinePosition === 21.1809)).toBe(true);
});

test("clips that share a section but not an interval are not scheduled together", () => {
  const group = selectSynchronizedPlaybackGroup([
    { id: "drums:section-a", sectionId: section, startTime: 21.1809, endTime: 25.1809 },
    { id: "bass:section-a", sectionId: section, startTime: 83.1809, endTime: 88 },
    { id: "vocals:section-a", sectionId: section, startTime: 22, endTime: 24 },
  ], 21.1809);
  expect(group.reference?.id).toBe("drums:section-a");
  expect(group.included.map((clip) => clip.id).sort()).toEqual(["drums:section-a", "vocals:section-a"]);
  const bass = group.decisions.find((decision) => decision.candidateClipId === "bass:section-a");
  expect(bass?.sectionId).toBe(section);
  expect(bass?.schedulingDecision).toBe("exclude-no-overlap");
});
