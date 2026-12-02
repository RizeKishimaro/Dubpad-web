import { expect, test } from "@playwright/test";

import {
  mapSourceSampleRate,
  mapTimelineToClipSource,
  sourceRangeMatchesTimeline,
} from "../src/features/audio-engine/sourceMapping";
import {
  getTransportSnapshot,
  publishTransportFrame,
  registerTransportFrameRenderer,
  resetTransport,
  subscribeTransport,
  subscribeTransportFrames,
  updateTransport,
} from "../src/stores/transport.store";
import {
  buildSectionsFromClientAnalysis,
  buildSectionSchedule,
  decodeStemWav,
} from "../src/lib/backendSeparationClient";
import type { AnalysisResult } from "../src/features/audio-analysis/analysisClient";
import {
  getProjectState,
  resetProject,
  setClientAnalysisTimeline,
} from "../src/stores/project.store";

test("timeline-to-buffer mapping uses clip source origin and buffer sample rate at 1x", () => {
  const mapping = mapTimelineToClipSource({
    timelinePosition: 12.5,
    clipStartTime: 10,
    sourceStartSample: 48_000,
    bufferSampleRate: 48_000,
    bufferLength: 192_000,
  });
  expect(mapping).toEqual({
    sourceOffsetSamples: 168_000,
    sourceOffsetSeconds: 3.5,
  });
});

test("split clip mapping begins at the split source frame and handles rate conversion", () => {
  const mapping = mapTimelineToClipSource({
    timelinePosition: 5.25,
    clipStartTime: 5,
    sourceStartSample: 22_050,
    bufferSampleRate: 44_100,
    bufferLength: 88_200,
  });
  expect(mapping).toEqual({
    sourceOffsetSamples: 33_075,
    sourceOffsetSeconds: 0.75,
  });
});

test("adjacent segment buffers map the shared boundary and late loading to the current timeline", () => {
  const beforeBoundary = mapTimelineToClipSource({
    timelinePosition: 0.999,
    clipStartTime: 0,
    sourceStartSample: 0,
    bufferSampleRate: 48_000,
    bufferLength: 48_000,
  });
  const atBoundary = mapTimelineToClipSource({
    timelinePosition: 1,
    clipStartTime: 1,
    sourceStartSample: 0,
    bufferSampleRate: 48_000,
    bufferLength: 48_000,
  });
  const lateLoadedAt = mapTimelineToClipSource({
    timelinePosition: 1.25,
    clipStartTime: 1,
    sourceStartSample: 0,
    bufferSampleRate: 48_000,
    bufferLength: 48_000,
  });

  expect(beforeBoundary?.sourceOffsetSamples).toBe(47_952);
  expect(atBoundary?.sourceOffsetSamples).toBe(0);
  expect(lateLoadedAt?.sourceOffsetSamples).toBe(12_000);
  expect(lateLoadedAt?.sourceOffsetSeconds).toBe(0.25);
});

test("source range duration must match timeline within one buffer sample", () => {
  expect(sourceRangeMatchesTimeline(0, 48_000, 0, 1, 48_000)).toBe(true);
  expect(sourceRangeMatchesTimeline(0, 47_000, 0, 1, 48_000)).toBe(false);
  expect(sourceRangeMatchesTimeline(100, 50, 0, 1, 48_000)).toBe(false);
});

test("timeline deltas map to integer AudioBuffer frames across sample rates", () => {
  const mapping = mapTimelineToClipSource({
    timelinePosition: 1 / 44_100,
    clipStartTime: 0,
    sourceStartSample: 7,
    bufferSampleRate: 48_000,
    bufferLength: 48_000,
  });
  expect(mapping?.sourceOffsetSamples).toBe(8);
  expect(mapping?.sourceOffsetSeconds).toBe(8 / 48_000);
});

test("source frame offsets are converted to the decoded AudioBuffer sample clock", () => {
  expect(mapSourceSampleRate(44_100, 44_100, 48_000)).toBe(48_000);
  expect(mapSourceSampleRate(22_050, 44_100, 48_000)).toBe(24_000);
  expect(mapSourceSampleRate(48_000, 48_000, 44_100)).toBe(44_100);
  expect(mapSourceSampleRate(-1, 44_100, 48_000)).toBeNull();
});

test("visual frame ticks do not broadcast full transport state", () => {
  resetTransport();
  let transportNotifications = 0;
  let frameNotifications = 0;
  const stopTransport = subscribeTransport(() => transportNotifications++);
  const stopFrames = subscribeTransportFrames(() => frameNotifications++);
  updateTransport({ isPlaying: true, currentTime: 3 });
  const fullStateNotifications = transportNotifications;
  publishTransportFrame(3.016);
  publishTransportFrame(3.032);
  expect(transportNotifications).toBe(fullStateNotifications);
  expect(frameNotifications).toBe(3);
  expect(getTransportSnapshot().currentTime).toBe(3.032);
  stopTransport();
  stopFrames();
  resetTransport();
});

test("transport frame renderers receive audio-clock positions without React store updates", () => {
  resetTransport();
  const positions: number[] = [];
  let transportNotifications = 0;
  const stopTransport = subscribeTransport(() => transportNotifications++);
  const unregisterRenderer = registerTransportFrameRenderer((position) => positions.push(position));
  const stateNotificationsBeforeFrames = transportNotifications;
  publishTransportFrame(2.5);
  publishTransportFrame(2.516);
  expect(positions).toEqual([0, 2.5, 2.516]);
  expect(transportNotifications).toBe(stateNotificationsBeforeFrames);
  unregisterRenderer();
  stopTransport();
  resetTransport();
});

test("backend PCM WAV stems preserve source rate, channels, and exact frames", () => {
  const samples = [8192, -8192, 16384, -16384];
  const bytes = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(bytes);
  const put = (offset: number, text: string) => [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  put(0, "RIFF"); view.setUint32(4, bytes.byteLength - 8, true); put(8, "WAVE");
  put(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 2, true); view.setUint32(24, 48_000, true);
  view.setUint32(28, 48_000 * 2 * 2, true); view.setUint16(32, 4, true);
  view.setUint16(34, 16, true); put(36, "data"); view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) => view.setInt16(44 + index * 2, sample, true));
  expect(decodeStemWav(bytes, { name: "drums", sampleRate: 48_000, channels: 2, frames: 2 }).map((channel) => [...channel]))
    .toEqual([[0.25, 0.5], [-0.25, -0.5]]);
  expect(() => decodeStemWav(bytes, { name: "drums", sampleRate: 44_100, channels: 2, frames: 2 })).toThrow();
});

test("browser downbeat analysis slices every full-length stem on identical source frames", () => {
  const stemNames = ["drums", "bass", "other", "vocals"] as const;
  const stems = Object.fromEntries(stemNames.map((name) => [
    name, [Float32Array.from({ length: 10 }, (_, index) => index)],
  ])) as Record<typeof stemNames[number], Float32Array[]>;
  const analysis: AnalysisResult = {
    bpm: 120, beatConfidence: 0.9, downbeatConfidence: 0.9, meter: 4, phase: 0,
    beats: [0, 0.2, 0.4, 0.6, 0.8], onsets: [], downbeats: [0, 0.4, 0.8],
    bars: [
      { number: 1, start: 0, end: 0.4, beats: [0, 0.2] },
      { number: 2, start: 0.4, end: 0.8, beats: [0.4, 0.6] },
      { number: 3, start: 0.8, end: 1, beats: [0.8] },
    ],
    duration: 1,
  };
  const sections = buildSectionsFromClientAnalysis("job-1", analysis, 10, 10, stems, "1bar");
  expect(sections.map(({ startSample, endSample }) => [startSample, endSample]))
    .toEqual([[0, 4], [4, 8], [8, 10]]);
  for (const section of sections) for (const stem of stemNames) {
    expect(section.stems[stem][0].length).toBe(section.endSample - section.startSample);
    expect([...section.stems[stem][0]]).toEqual([...section.stems.drums[0]]);
  }
  expect(() => buildSectionsFromClientAnalysis("job-1", { ...analysis, downbeats: [0, 1] }, 10, 10, stems, "1bar"))
    .toThrow("not a strictly increasing source-frame timestamp");
});

test("segment sizes group the same integer downbeat intervals and preserve a partial final bar", () => {
  const downbeats = [200, 400, 600, 800];
  const schedule = (size: "1bar" | "2bars" | "4bars") =>
    buildSectionSchedule("test", 1_000, 1_000, [], downbeats, size, 4);

  const oneBar = schedule("1bar");
  const twoBars = schedule("2bars");
  const fourBars = schedule("4bars");
  expect(oneBar.map(({ startSample, endSample }) => [startSample, endSample])).toEqual([
    [0, 200], [200, 400], [400, 600], [600, 800], [800, 1_000],
  ]);
  expect(twoBars.map(({ startSample, endSample }) => [startSample, endSample])).toEqual([
    [0, 200], [200, 600], [600, 1_000],
  ]);
  expect(fourBars.map(({ startSample, endSample }) => [startSample, endSample])).toEqual([
    [0, 200], [200, 1_000],
  ]);
  const finalBar = oneBar.at(-1);
  expect(finalBar?.endSample).toBe(1_000);
  expect(finalBar ? finalBar.endSample - finalBar.startSample : 0).toBe(200);
  for (const sections of [oneBar, twoBars, fourBars]) {
    expect(sections[0].startSample).toBe(0);
    expect(sections.at(-1)?.endSample).toBe(1_000);
    for (let index = 1; index < sections.length; index++) {
      expect(sections[index].startSample).toBe(sections[index - 1].endSample);
    }
  }
});

test("irregular or missing downbeats are used as supplied without inventing rounded boundaries", () => {
  const sections = buildSectionSchedule("test", 48_000, 600_000, [], [0, 192_000, 576_000], "1bar", 4);
  expect(sections.map(({ startSample, endSample }) => [startSample, endSample])).toEqual([
    [0, 192_000], [192_000, 576_000], [576_000, 600_000],
  ]);
  expect(sections.every((section) => section.startTime === section.startSample / 48_000 &&
    section.endTime === section.endSample / 48_000)).toBe(true);

  const beatFrames = Array.from({ length: 9 }, (_, index) => index * 48_000);
  const recovered = buildSectionSchedule("test", 48_000, 432_000, beatFrames, [0, 384_000], "1bar", 4);
  expect(recovered.map(({ startSample, endSample }) => [startSample, endSample])).toEqual([
    [0, 192_000], [192_000, 384_000], [384_000, 432_000],
  ]);
});

test("one beat segmentation requires beat markers and keeps an incomplete final beat", () => {
  expect(() => buildSectionSchedule("test", 1_000, 1_000, [], [0], "beat", 4)).toThrow(
    "Whole-song browser beat analysis must complete before beat sectioning stems.",
  );
  const sections = buildSectionSchedule("test", 1_000, 1_000, [0, 125, 250, 375, 500, 625, 750], [0], "beat", 4);
  expect(sections.map(({ startSample, endSample }) => [startSample, endSample])).toEqual([
    [0, 125], [125, 250], [250, 375], [375, 500], [500, 625], [625, 750], [750, 1_000],
  ]);
});

test("browser analysis is the master timeline authority and maps timestamps to source frames", () => {
  const analysis: AnalysisResult = {
    bpm: 120, beatConfidence: 0.9, downbeatConfidence: 0.8, meter: 4, phase: 0.123,
    beats: [0.123, 0.623], onsets: [], downbeats: [0.123, 2.123],
    bars: [
      { number: 1, start: 0.123, end: 2.123, beats: [0.123, 0.623] },
      { number: 2, start: 2.123, end: 10, beats: [] },
    ],
    duration: 10,
  };
  resetProject();
  setClientAnalysisTimeline(analysis, 48_000, 480_000);
  const timeline = getProjectState().masterTimeline;
  expect(timeline?.beatSamples).toEqual([5_904, 29_904]);
  expect(timeline?.downbeatSamples).toEqual([5_904, 101_904]);
  expect(timeline?.bars.map(({ startSample, endSample }) => [startSample, endSample]))
    .toEqual([[5_904, 101_904], [101_904, 480_000]]);
  expect(getProjectState().beatMarkerGrid?.engine).toBe("@audio/beat + @audio/mir-downbeat");
  expect(getProjectState().beatMarkerGrid?.inputStem).toBe("mix");
  expect(() => setClientAnalysisTimeline({ ...analysis, downbeats: [0, 10] }, 48_000, 480_000))
    .toThrow("outside or out of order on the source-frame timeline");
  resetProject();
});

test("master sample ranges reject invalid, fractional, and out-of-source boundaries", async () => {
  const { assertSourceRange, sampleToTimelineSeconds } = await import("../src/features/audio-engine/sourceMapping");
  expect(() => assertSourceRange(0, 48_000, 48_000, 96_000)).not.toThrow();
  expect(() => assertSourceRange(0.5, 48_000, 48_000, 96_000)).toThrow();
  expect(() => assertSourceRange(48_000, 48_000, 48_000, 96_000)).toThrow();
  expect(() => assertSourceRange(0, 96_001, 48_000, 96_000)).toThrow();
  expect(sampleToTimelineSeconds(48_000, 48_000)).toBe(1);
  expect(() => sampleToTimelineSeconds(-1, 48_000)).toThrow();
});

test("clip source mapping fails closed when a mapped frame leaves its buffer", () => {
  expect(mapTimelineToClipSource({
    timelinePosition: 5,
    clipStartTime: 0,
    sourceStartSample: 0,
    bufferSampleRate: 48_000,
    bufferLength: 48_000,
  })).toBeNull();
  expect(mapTimelineToClipSource({
    timelinePosition: 1,
    clipStartTime: 0,
    sourceStartSample: 12_000,
    bufferSampleRate: 48_000,
    bufferLength: 48_000,
  })).toBeNull();
});

test("section schedule requires browser whole-song downbeat detection", async () => {
  const { buildSectionSchedule } = await import("../src/lib/backendSeparationClient");
  expect(() => buildSectionSchedule("test-job", 48_000, 192_000, [0, 48_000, 96_000], [], "1bar", 4)).toThrow(
    "Whole-song browser downbeat analysis must complete before sectioning stems.",
  );
  const sections = buildSectionSchedule("test-job", 48_000, 192_000, [0, 48_000, 96_000], [0, 96_000], "1bar", 4);
  expect(sections[0].startSample).toBe(0);
  expect(sections.at(-1)?.endSample).toBe(192_000);
  expect(sections.every((section, index) =>
    section.startTime === section.startSample / 48_000 &&
    section.endTime === section.endSample / 48_000 &&
    (index === 0 || sections[index - 1].endSample === section.startSample),
  )).toBe(true);
});
