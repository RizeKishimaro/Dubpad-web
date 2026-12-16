/**
 * Fit the exact-tempo grid on the drums stem (Trello nj6pfG1L).
 *
 * In the full mix a loud bassline can pull the kick fit off the real tempo
 * (Hardrive - Deep Inside: mix 123.27 BPM, drums stem 123.62 BPM). By the time
 * bars are cut the drums stem exists, so the grid is fitted on it instead.
 */
import { API_BASE_URL } from "../../lib/api";
import { getAudioContext } from "../audio-engine/AudioContextManager";
import type { SeparatedSection } from "../stem-separation/separationScheduler";
import type { AnalysisResult, BarAnalysis } from "./analysisClient";

export type DrumsGrid = {
  bpm: number;
  beats: number[];
  downbeats: number[];
  kicksUsed: number;
  medianKickMissMs: number;
};

export type DrumsGridRequest = {
  type: "drums-grid";
  jobId: string;
  samples: Float32Array;
  sampleRate: number;
  finderBpm: number;
  finderDownbeats: number[];
  /** Beat This! beats: the kick is only looked for near these. */
  nearBeats?: number[];
};

type DrumsGridResponse =
  | ({ type: "drums-grid-complete"; jobId: string } & DrumsGrid)
  | { type: "drums-grid-failed"; jobId: string; message: string };

/** Beat This! beats and downbeats for a song, found by the backend. Null when it can't run. */
export async function loadBeatThis(
  projectId: string,
  signal: AbortSignal,
): Promise<{ beats: number[]; downbeats: number[] } | null> {
  const response = await fetch(`${API_BASE_URL}/projects/${encodeURIComponent(projectId)}/beats`, { signal });
  if (!response.ok) {
    console.warn("Beat This! is not available for this song:", response.status, await response.text());
    return null;
  }
  const result = await response.json() as { beats: number[]; downbeats: number[] };
  return result.beats.length && result.downbeats.length ? result : null;
}

/**
 * Keeps the grid's timing but moves beat 1 to the beat that most of Beat This!'s
 * downbeats land on. The whole song votes, so a few wrong bars (Disclosure's intro)
 * don't decide it.
 */
export function withBeatOneFrom(grid: DrumsGrid, downbeats: number[]): DrumsGrid {
  const beat = 60 / grid.bpm;
  const votes = [0, 0, 0, 0];
  for (const time of downbeats) {
    const index = Math.round((time - grid.beats[0]) / beat);
    if (index < 0 || index >= grid.beats.length) continue;
    if (Math.abs(grid.beats[index] - time) < beat / 2) votes[index % 4]++;
  }
  const phase = votes.indexOf(Math.max(...votes));
  // Same start rule as the grid fit: first bar line near Beat This!'s first downbeat.
  const bar = beat * 4;
  const line = grid.beats[0] + phase * beat;
  const startFrom = Math.max(0, downbeats[0] - bar / 2);
  const first = line + Math.ceil((startFrom - line) / bar) * bar;
  const end = grid.beats[grid.beats.length - 1] + beat;
  const beats: number[] = [];
  for (let t = first; t < end; t += beat) beats.push(t);
  return { ...grid, beats, downbeats: beats.filter((_, index) => index % 4 === 0) };
}

/** Mono drums stem for a full-length section, at the audio context's sample rate. */
export async function loadDrumsStem(
  section: SeparatedSection,
  signal: AbortSignal,
): Promise<{ samples: Float32Array; sampleRate: number } | null> {
  const local = section.stems.drums;
  if (local.length && local[0].length) {
    return { samples: downmix(local), sampleRate: section.sampleRate };
  }
  const source = section.serverStems?.drums;
  if (!source?.parts.length) return null;
  const context = getAudioContext();
  const pieces: Float32Array[] = [];
  for (const part of [...source.parts].sort((a, b) => a.startSample - b.startSample)) {
    const response = await fetch(part.url, { signal });
    if (!response.ok) throw new Error(`Could not fetch the drums stem (${response.status}).`);
    const decoded = await context.decodeAudioData(await response.arrayBuffer());
    pieces.push(downmix(Array.from({ length: decoded.numberOfChannels }, (_, index) => decoded.getChannelData(index))));
  }
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0);
  const samples = new Float32Array(total);
  let offset = 0;
  for (const piece of pieces) {
    samples.set(piece, offset);
    offset += piece.length;
  }
  return { samples, sampleRate: context.sampleRate };
}

/** Runs the fit in the analysis worker so the page doesn't freeze. Resolves null when the fit fails. */
export function fitGridOnDrums(
  drums: { samples: Float32Array; sampleRate: number },
  finderBpm: number,
  finderDownbeats: number[],
  nearBeats?: number[],
): { result: Promise<DrumsGrid | null>; cancel: () => void } {
  const worker = new Worker(new URL("../../workers/analysis.worker.ts", import.meta.url), { type: "module" });
  const jobId = crypto.randomUUID();
  const result = new Promise<DrumsGrid | null>((resolve) => {
    worker.onmessage = (event: MessageEvent<DrumsGridResponse>) => {
      const response = event.data;
      if (response.jobId !== jobId) return;
      worker.terminate();
      if (response.type === "drums-grid-complete") {
        const { bpm, beats, downbeats, kicksUsed, medianKickMissMs } = response;
        resolve({ bpm, beats, downbeats, kicksUsed, medianKickMissMs });
      } else {
        console.warn("Drums-stem grid fit failed:", response.message);
        resolve(null);
      }
    };
    worker.onerror = (event) => {
      console.warn("Drums-stem grid worker failed:", event.message);
      worker.terminate();
      resolve(null);
    };
  });
  const request: DrumsGridRequest = {
    type: "drums-grid",
    jobId,
    samples: drums.samples,
    sampleRate: drums.sampleRate,
    finderBpm,
    finderDownbeats,
    nearBeats,
  };
  worker.postMessage(request, [drums.samples.buffer]);
  return { result, cancel: () => worker.terminate() };
}

/** The mix analysis with its grid swapped for the drums-stem grid. */
export function withDrumsGrid(analysis: AnalysisResult, grid: DrumsGrid): AnalysisResult {
  const downbeats = grid.downbeats.filter((time) => time < analysis.duration);
  const beats = grid.beats.filter((time) => time < analysis.duration);
  return { ...analysis, bpm: grid.bpm, beats, downbeats, bars: barsFromGrid(downbeats, beats, analysis.duration) };
}

export function barsFromGrid(downbeats: number[], beats: number[], duration: number): BarAnalysis[] {
  return downbeats.map((start, index) => {
    const end = downbeats[index + 1] ?? duration;
    return { number: index + 1, start, end, beats: beats.filter((beat) => beat >= start && beat < end) };
  });
}

function downmix(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0].slice();
  const mono = new Float32Array(channels[0].length);
  for (const channel of channels) {
    for (let i = 0; i < mono.length; i++) mono[i] += channel[i] / channels.length;
  }
  return mono;
}
