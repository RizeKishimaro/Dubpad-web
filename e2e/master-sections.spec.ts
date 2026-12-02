import { expect, test } from "@playwright/test";

import type { SeparationSection, StemName } from "../src/features/stem-separation/chunkEngine";
import { assembleMasterTimelineSections } from "../src/features/stem-separation/separationPlan";
import type { SeparatedSection } from "../src/features/stem-separation/separationScheduler";
import { getClipState, registerSectionClips, resetClips } from "../src/stores/clip.store";
import { getProjectState, resetProject, setClientAnalysisTimeline } from "../src/stores/project.store";

const sampleRate = 10;
const stems: StemName[] = ["drums", "bass", "other", "vocals"];

function section(id: string, index: number, startSample: number, endSample: number): SeparationSection {
  return {
    id, index, startBar: index * 2 + 1, endBar: index * 2 + 2,
    startSample, endSample,
    startTime: startSample / sampleRate, endTime: endSample / sampleRate,
    processStartSample: startSample, processEndSample: endSample,
    trimStartSample: 0, trimEndSample: endSample - startSample,
    duration: (endSample - startSample) / sampleRate,
    chunkIds: [id], kind: "bars",
  };
}

function separated(id: string, index: number, startSample: number, endSample: number): SeparatedSection {
  const frames = endSample - startSample;
  const audio = Object.fromEntries(stems.map((stem, stemIndex) => [stem, [
    Float32Array.from({ length: frames }, (_, frame) => startSample + frame + stemIndex / 10),
    Float32Array.from({ length: frames }, (_, frame) => startSample + frame + stemIndex / 10 + 0.01),
  ]])) as Record<StemName, Float32Array[]>;
  return {
    id, index, startBar: index * 2 + 1, endBar: index * 2 + 2,
    startSample, endSample,
    startTime: startSample / sampleRate, endTime: endSample / sampleRate,
    sampleRate, stems: audio,
  };
}

test("drum master boundaries recut every stereo stem, including a partial final section", () => {
  const output = assembleMasterTimelineSections(
    [separated("source-a", 0, 0, 5), separated("source-b", 1, 5, 10)],
    [section("master-0", 0, 0, 3), section("master-1", 1, 3, 8), section("master-2", 2, 8, 10)],
    sampleRate,
  );

  expect(output.map(({ id, index, startSample, endSample }) => ({ id, index, startSample, endSample }))).toEqual([
    { id: "master-0", index: 0, startSample: 0, endSample: 3 },
    { id: "master-1", index: 1, startSample: 3, endSample: 8 },
    { id: "master-2", index: 2, startSample: 8, endSample: 10 },
  ]);
  for (const result of output) {
    expect(result.startTime).toBe(result.startSample / sampleRate);
    expect(result.endTime).toBe(result.endSample / sampleRate);
    for (const stem of stems) {
      expect(result.stems[stem]).toHaveLength(2);
      expect(result.stems[stem].every((channel) => channel.length === result.endSample - result.startSample)).toBe(true);
      expect(result.stems[stem][0][0]).toBe(Math.fround(result.startSample + stems.indexOf(stem) / 10));
    }
  }
  expect(output.at(-1)?.endSample - output.at(-1)!.startSample).toBe(2);
});

test("reconstructed sections reproduce the complete stereo stems sample-for-sample", () => {
  const sourceRanges: Array<[number, number]> = [[0, 5], [5, 9], [9, 13]];
  const source = sourceRanges.map(([start, end], index) => separated(`source-${index}`, index, start, end));
  const targetRanges: Array<[number, number]> = [[0, 4], [4, 11], [11, 13]];
  const targets = targetRanges.map(([start, end], index) => section(`target-${index}`, index, start, end));

  // Binary fractions make the expected Float32 PCM values exactly representable.
  for (const item of source) {
    for (const stem of stems) {
      const stemIndex = stems.indexOf(stem);
      item.stems[stem] = [0, 1].map((channel) => Float32Array.from(
        { length: item.endSample - item.startSample },
        (_, frame) => ((item.startSample + frame) % 8) / 8 + stemIndex / 16 + channel / 32,
      ));
    }
  }

  const output = assembleMasterTimelineSections(source, targets, sampleRate);
  const expectedFrames = 13;
  expect(output.reduce((frames, item) => frames + item.endSample - item.startSample, 0)).toBe(expectedFrames);
  expect(output.at(-1)?.endSample).toBe(expectedFrames);

  for (const stem of stems) {
    for (let channel = 0; channel < 2; channel++) {
      const reconstructed = Float32Array.from(output.flatMap((item) => [...item.stems[stem][channel]]));
      const expected = Float32Array.from(
        { length: expectedFrames },
        (_, frame) => frame % 8 / 8 + stems.indexOf(stem) / 16 + channel / 32,
      );
      expect(reconstructed).toEqual(expected);
    }
  }

  // The reconstructed PCM frame domain and final arrangement endpoint must
  // describe the same duration, including the short final section.
  expect(expectedFrames / sampleRate).toBe(output.at(-1)!.endTime);
});

test("master schedule rejects gaps and source sections with inconsistent stereo lengths", () => {
  expect(() => assembleMasterTimelineSections(
    [separated("source", 0, 0, 10)],
    [section("master-0", 0, 0, 3), section("master-1", 1, 4, 10)],
    sampleRate,
  )).toThrow(/Gap or overlap in master section schedule/);

  const invalid = separated("source", 0, 0, 10);
  invalid.stems.vocals[1] = new Float32Array(9);
  expect(() => assembleMasterTimelineSections(
    [invalid], [section("master-0", 0, 0, 10)], sampleRate,
  )).toThrow(/Invalid vocals sample range/);
});

test("master schedule rejects duplicate IDs and inconsistent output channel counts", () => {
  expect(() => assembleMasterTimelineSections(
    [separated("source", 0, 0, 10)],
    [section("same", 0, 0, 5), section("same", 1, 5, 10)],
    sampleRate,
  )).toThrow(/Duplicate master section ID/);

  const second = separated("source-b", 1, 5, 10);
  second.stems.other = [second.stems.other[0]];
  expect(() => assembleMasterTimelineSections(
    [separated("source-a", 0, 0, 5), second],
    [section("master", 0, 0, 10)],
    sampleRate,
  )).toThrow(/Inconsistent channel count for other/);
});

test("section registration is idempotent and registers four clips on identical boundaries", () => {
  resetClips();
  const result = assembleMasterTimelineSections(
    [separated("source", 0, 0, 10)],
    [section("master-section", 0, 2, 7)],
    sampleRate,
  )[0];

  registerSectionClips(result);
  registerSectionClips(result);
  const registered = Object.values(getClipState().clips);
  expect(registered).toHaveLength(4);
  expect(registered.map((clip) => clip.sectionId)).toEqual(Array(4).fill("master-section"));
  expect(registered.every((clip) => clip.startTime === 0.2 && clip.endTime === 0.7)).toBe(true);
  expect(registered.every((clip) => clip.sourceStartSample === 0 && clip.sourceEndSample === 5)).toBe(true);
  resetClips();
});


test("whole-song drum markers become one strict integer parent-frame timeline", () => {
  resetProject();
  const rate = 44_100;
  const frames = 441_001;
  const frameTimes = (samples: number[]) => samples.map((sample) => sample / rate);
  const downbeatFrames = [1_234, 88_201, 176_402, 264_603];
  const beatFrames = [1_234, 23_234, 45_234, 67_234, 88_201, 110_201, 132_201, 154_201];
  const analysis = {
    bpm: 120,
    beatConfidence: 0.95,
    downbeatConfidence: 0.9,
    meter: 4,
    phase: 0,
    beats: frameTimes(beatFrames),
    onsets: frameTimes(beatFrames),
    downbeats: frameTimes(downbeatFrames),
    bars: downbeatFrames.map((start, index) => ({
      number: index + 1,
      start: start / rate,
      end: (downbeatFrames[index + 1] ?? frames) / rate,
      beats: [],
    })),
    duration: frames / rate,
  };

  setClientAnalysisTimeline(analysis, rate, frames);
  const timeline = getProjectState().masterTimeline;
  expect(timeline?.originSample).toBe(0);
  expect(timeline?.sampleRate).toBe(rate);
  expect(timeline?.downbeatSamples).toEqual(downbeatFrames);
  expect(timeline?.beatSamples).toEqual(beatFrames);
  expect(getProjectState().beatMarkerGrid?.inputStem).toBe("drums");
  resetProject();
});

test("whole-song drum analysis rejects duplicate or incomplete markers instead of falling back", () => {
  resetProject();
  const rate = 1_000;
  const base = {
    bpm: 120,
    beatConfidence: 1,
    downbeatConfidence: 1,
    meter: 4,
    phase: 0,
    beats: [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75],
    onsets: [0.1, 0.2],
    downbeats: [0, 1],
    bars: [
      { number: 1, start: 0, end: 1, beats: [] },
      { number: 2, start: 1, end: 2, beats: [] },
    ],
    duration: 2,
  };
  expect(() => setClientAnalysisTimeline({
    ...base,
    beats: [...base.beats.slice(0, 1), 0.0001, ...base.beats.slice(1)],
  }, rate, 2_000)).toThrow(/collapse or move backward/);
  expect(() => setClientAnalysisTimeline({
    ...base,
    downbeats: [0],
    bars: [{ number: 1, start: 0, end: 2, beats: [] }],
  }, rate, 2_000)).toThrow(/fewer than 2 downbeat markers/);
  resetProject();
});
