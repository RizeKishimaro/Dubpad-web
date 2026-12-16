

import { detect } from "@audio/beat";
import downbeat from "@audio/mir-downbeat";
import { fitExactTempoGrid } from "../features/audio-analysis/exactTempoGrid";
import type { DrumsGridRequest } from "../features/audio-analysis/drumsStemGrid";

type AnalyzeRequest = {
  type: "analyze";
  jobId: string;
  samples?: Float32Array;
  channels?: Float32Array[];
  sampleRate: number;
  meter: number;
};

type WorkerScope = {
  onmessage: ((event: MessageEvent<AnalyzeRequest | DrumsGridRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

const scope = self as unknown as WorkerScope;

scope.onmessage = (event: MessageEvent<AnalyzeRequest | DrumsGridRequest>) => {
  const request = event.data;

  if (request.type === "drums-grid") {
    fitOnDrums(request);
    return;
  }
  if (request.type !== "analyze") return;

  const { jobId, sampleRate, meter } = request;

  const send = (message: Record<string, unknown>) => {
    scope.postMessage({ ...message, jobId });
  };

  try {
    const samples = request.samples ?? downmix(request.channels ?? []);
    if (!samples.length || sampleRate <= 0) {
      throw new Error("Invalid audio samples or sample rate.");
    }

    if (!Number.isInteger(meter) || meter < 2 || meter > 7) {
      throw new Error("Meter must be an integer between 2 and 7.");
    }

    send({
      type: "status",
      stage: "beats",
      message: "Detecting beats and onsets...",
    });

    const beatResult = detect(samples, { fs: sampleRate });

    let beats = Array.from(beatResult.beats);
    const onsets = Array.from(beatResult.onsets);

    if (beats.length < meter * 2) {
      throw new Error("Not enough beats to estimate downbeats.");
    }

    send({
      type: "status",
      stage: "downbeats",
      message: "Estimating musical bar positions...",
    });

    const result = downbeat(samples, {
      beats,
      fs: sampleRate,
      meter,
    });

    let downbeats = Array.from(result.downbeats);
    const finderDownbeats = downbeats.slice();

    if (!downbeats.length) {
      throw new Error("No downbeats detected.");
    }

    // Swap the whole-number-BPM grid for an even grid at the song's exact tempo,
    // lined up with the kick (Trello nj6pfG1L). Falls back to the finder's grid
    // when the fit isn't trustworthy. Refitted on the drums stem later.
    let bpm = beatResult.bpm;
    const exact = meter === 4 ? fitExactTempoGrid(samples, sampleRate, beatResult.bpm, downbeats) : null;
    if (exact) {
      bpm = exact.bpm;
      beats = exact.beats;
      downbeats = exact.downbeats;
    }

    const bars = downbeats.map((start, index) => {
      const end = downbeats[index + 1] ?? samples.length / sampleRate;

      return {
        number: index + 1,
        start,
        end,
        beats: beats.filter(
          (beat) => beat >= start && beat < end,
        ),
      };
    });

    send({
      type: "complete",
      bpm,
      beatConfidence: beatResult.confidence,
      downbeatConfidence: result.confidence,
      meter: result.meter,
      phase: result.phase,
      beats,
      onsets,
      downbeats,
      bars,
      duration: samples.length / sampleRate,
      finderBpm: beatResult.bpm,
      finderDownbeats,
    });
  } catch (error) {
    send({
      type: "error",
      message:
        error instanceof Error
          ? error.message
          : String(error),
    });
  }
};

/**
 * Exact-tempo grid fitted on the drums stem. Beat 1 starts from today's finder
 * on the full mix; Beat This! beats, when given, guide where the beat sits.
 */
function fitOnDrums(request: DrumsGridRequest) {
  const { jobId, samples, sampleRate, finderBpm, finderDownbeats } = request;
  try {
    const grid = fitExactTempoGrid(samples, sampleRate, finderBpm, finderDownbeats, request.nearBeats);
    if (!grid) {
      scope.postMessage({ type: "drums-grid-failed", jobId, message: "No trustworthy fit on the drums stem." });
      return;
    }
    scope.postMessage({ type: "drums-grid-complete", jobId, ...grid });
  } catch (error) {
    scope.postMessage({ type: "drums-grid-failed", jobId, message: error instanceof Error ? error.message : String(error) });
  }
}

function downmix(channels: Float32Array[]): Float32Array {
  if (!channels.length) return new Float32Array();
  const frameCount = channels[0].length;
  if (channels.some((channel) => channel.length !== frameCount)) {
    throw new Error("Decoded audio channels have inconsistent frame counts.");
  }
  if (channels.length === 1) return channels[0];
  const mono = new Float32Array(frameCount);
  const scale = 1 / channels.length;
  for (const channel of channels) {
    for (let frame = 0; frame < frameCount; frame++) {
      mono[frame] += channel[frame] * scale;
    }
  }
  return mono;
}

export { };
