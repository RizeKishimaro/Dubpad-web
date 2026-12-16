/** Bump when browser analysis code or its libraries change. */
export const ANALYSIS_VERSION = "browser-mix-v2";

export type BarAnalysis = {
  number: number;
  start: number;
  end: number;
  beats: number[];
};

export type AnalysisResult = {
  bpm: number;
  beatConfidence: number;
  downbeatConfidence: number;
  meter: number;
  phase: number;
  beats: number[];
  onsets: number[];
  downbeats: number[];
  bars: BarAnalysis[];
  duration: number;
  /** Today's finder BPM and downbeats on the full mix, before the exact-tempo fit. */
  finderBpm?: number;
  finderDownbeats?: number[];
};

type WorkerResponse =
  | {
    type: "status";
    jobId: string;
    stage: string;
    message: string;
  }
  | ({
    type: "complete";
    jobId: string;
  } & AnalysisResult)
  | {
    type: "error";
    jobId: string;
    message: string;
  };

type AnalyzeRequest = {
  type: "analyze";
  jobId: string;
  sampleRate: number;
  meter: number;
} & ({ samples: Float32Array; channels?: never } | { channels: Float32Array[]; samples?: never });

type AnalysisCallbacks = {
  onStatus?: (stage: string, message: string) => void;
  onComplete: (result: AnalysisResult) => void;
  onError: (message: string) => void;
};

export function analyzeAudio(
  audio: Float32Array | AudioBuffer,
  sampleRate: number,
  meter: number,
  callbacks: AnalysisCallbacks,
) {
  const worker = new Worker(
    new URL("../../workers/analysis.worker.ts", import.meta.url),
    { type: "module" },
  );

  const jobId = crypto.randomUUID();

  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const response = event.data;

    if (response.jobId !== jobId) return;

    switch (response.type) {
      case "status":
        callbacks.onStatus?.(response.stage, response.message);
        break;

      case "complete": {
        const result: AnalysisResult = {
          bpm: response.bpm,
          beatConfidence: response.beatConfidence,
          downbeatConfidence: response.downbeatConfidence,
          meter: response.meter,
          phase: response.phase,
          beats: response.beats,
          onsets: response.onsets,
          downbeats: response.downbeats,
          bars: response.bars,
          duration: response.duration,
          finderBpm: response.finderBpm,
          finderDownbeats: response.finderDownbeats,
        };
        callbacks.onComplete(result);
        worker.terminate();
        break;
      }

      case "error":
        callbacks.onError(response.message);
        worker.terminate();
        break;
    }
  };

  worker.onerror = (event) => {
    callbacks.onError(event.message || "Audio analysis worker failed.");
    worker.terminate();
  };

  // Copy PCM for transfer so the worker can analyze it without blocking the UI
  // thread or detaching audio owned by the playback engine.
  if (audio instanceof Float32Array) {
    const samples = audio.slice();
    const request: AnalyzeRequest = { type: "analyze", jobId, samples, sampleRate, meter };
    worker.postMessage(request, [samples.buffer]);
  } else {
    const channels = Array.from({ length: audio.numberOfChannels }, (_, index) =>
      audio.getChannelData(index).slice());
    const request: AnalyzeRequest = { type: "analyze", jobId, channels, sampleRate: audio.sampleRate, meter };
    worker.postMessage(request, channels.map((channel) => channel.buffer));
  }

  // Calling this terminates the analysis job.
  return () => worker.terminate();
}
