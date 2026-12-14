import { expect, test } from "@playwright/test";

import { ANALYSIS_VERSION, type AnalysisResult } from "../src/features/audio-analysis/analysisClient";
import { beginSavedStemImport } from "../src/lib/savedStemReuse";

const analysis: AnalysisResult = {
  bpm: 120,
  beatConfidence: 1,
  downbeatConfidence: 1,
  meter: 4,
  phase: 0,
  beats: [0.5],
  onsets: [],
  downbeats: [0.5],
  bars: [{ number: 1, start: 0.5, end: 2.5, beats: [0.5] }],
  duration: 2,
};

function savedSong(sampleRate = 44_100) {
  return {
    project_id: "project-1",
    job: {
      id: "job-1",
      project_id: "project-1",
      status: "SUCCEEDED",
      progress: 100,
      error_message: null,
      result_metadata: { projectId: "project-1" },
    },
    analysis: {
      sample_rate: sampleRate,
      engine_version: ANALYSIS_VERSION,
      result: analysis,
    },
  };
}

test("failed lookup or stem download falls back to normal separation", async () => {
  const file = new File([Uint8Array.from([1, 2, 3, 4])], "song.wav", { type: "audio/wav" });

  let separated = 0;
  let warned = 0;
  let reused = 0;
  await beginSavedStemImport({
    file,
    sampleRate: 44_100,
    fetcher: async () => new Response("unavailable", { status: 500 }),
    warn: () => { warned += 1; },
    onReusedStems: () => { reused += 1; },
    separate: async () => { separated += 1; },
    loadJob: async () => { throw new Error("stem download should not run"); },
  });
  expect(separated).toBe(1);
  expect(warned).toBe(1);
  expect(reused).toBe(0);

  separated = 0;
  warned = 0;
  await beginSavedStemImport({
    file,
    sampleRate: 44_100,
    fetcher: async () => Response.json(savedSong()),
    warn: () => { warned += 1; },
    onReusedStems: () => { reused += 1; },
    separate: async () => { separated += 1; },
    loadJob: async () => { throw new Error("stem file missing"); },
  });
  expect(separated).toBe(1);
  expect(warned).toBe(1);
  expect(reused).toBe(0);
});

test("a failed upload for a new song is reported, not swallowed", async () => {
  const file = new File([Uint8Array.from([1, 2, 3, 4])], "new-song.wav", { type: "audio/wav" });
  let separated = 0;
  let warned = 0;
  await expect(beginSavedStemImport({
    file,
    sampleRate: 44_100,
    fetcher: async () => new Response("not found", { status: 404 }),
    warn: () => { warned += 1; },
    onReusedStems: () => { throw new Error("a new song should not reuse stems"); },
    separate: async () => {
      separated += 1;
      throw new Error("upload failed");
    },
    loadJob: async () => { throw new Error("stem download should not run"); },
  })).rejects.toThrow("upload failed");
  expect(separated).toBe(1);
  expect(warned).toBe(0);
});

test("a failed upload after a failed reuse is reported, not swallowed", async () => {
  const file = new File([Uint8Array.from([1, 2, 3, 4])], "song.wav", { type: "audio/wav" });
  let separated = 0;
  await expect(beginSavedStemImport({
    file,
    sampleRate: 44_100,
    fetcher: async () => Response.json(savedSong()),
    warn: () => undefined,
    onReusedStems: () => undefined,
    separate: async () => {
      separated += 1;
      throw new Error("upload failed");
    },
    loadJob: async () => { throw new Error("stem file missing"); },
  })).rejects.toThrow("upload failed");
  expect(separated).toBe(1);
});

test("a matching saved analysis is used without separating again", async () => {
  const file = new File([Uint8Array.from([1, 2, 3, 4])], "renamed.wav", { type: "audio/wav" });
  let separated = false;
  let received: AnalysisResult | null = null;
  await beginSavedStemImport({
    file,
    sampleRate: 44_100,
    fetcher: async () => Response.json(savedSong()),
    warn: () => { throw new Error("a matching song should not warn"); },
    onReusedStems: (saved) => { received = saved; },
    separate: async () => { separated = true; },
    loadJob: async () => undefined,
  });
  expect(separated).toBe(false);
  expect(received).toEqual(analysis);
});

test("a different analysis sample rate reuses stems and analyzes again", async () => {
  const file = new File([Uint8Array.from([1, 2, 3, 4])], "song.wav", { type: "audio/wav" });
  let separated = false;
  let received: AnalysisResult | null = analysis;
  await beginSavedStemImport({
    file,
    sampleRate: 48_000,
    fetcher: async () => Response.json(savedSong(44_100)),
    warn: () => { throw new Error("a sample-rate mismatch should not warn"); },
    onReusedStems: (saved) => { received = saved; },
    separate: async () => { separated = true; },
    loadJob: async () => undefined,
  });
  expect(separated).toBe(false);
  expect(received).toBeNull();
});
