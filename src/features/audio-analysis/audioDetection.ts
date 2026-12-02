export type AudioDetectionBar = {
  number: number;
  start: number;
  end: number;
  beats: number[];
};

export type AudioDetectionResult = {
  bpm: number;
  beatConfidence: number;
  downbeatConfidence: number;
  meter: number;
  phase: number;
  beats: number[];
  onsets: number[];
  downbeats: number[];
  bars: AudioDetectionBar[];
  duration: number;
};

type WorkerResponse =
  | { type: "status"; jobId: string; stage: string; message: string }
  | ({ type: "complete"; jobId: string } & AudioDetectionResult)
  | { type: "error"; jobId: string; message: string };

type DetectionCallbacks = {
  onStatus?: (stage: string, message: string) => void;
  onComplete: (result: AudioDetectionResult) => void;
  onError: (message: string) => void;
};

/**
 * Detect one whole-song timeline from the separated drums stem.
 * The caller supplies every channel from the canonical full-length parent
 * stem, not a per-section crop. The worker receives copies so playback PCM
 * remains owned by the audio engine.
 */
export function detectAudioTimeline(
  drumChannels: Float32Array[],
  sampleRate: number,
  meter: number,
  callbacks: DetectionCallbacks,
): () => void {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
    throw new Error("Drum timeline sample rate must be a positive integer.");
  }
  if (!Number.isInteger(meter) || meter < 2 || meter > 7) {
    throw new Error("Meter must be an integer between 2 and 7.");
  }
  if (!drumChannels.length || drumChannels.some((channel) =>
    !(channel instanceof Float32Array) || channel.length !== drumChannels[0].length)) {
    throw new Error("The complete drums stem must contain equally sized PCM channels.");
  }
  if (!drumChannels[0].length) throw new Error("The complete drums stem is empty.");

  const worker = new Worker(
    new URL("../../workers/audioDetection.worker.ts", import.meta.url),
    { type: "module" },
  );
  const jobId = crypto.randomUUID();
  let settled = false;

  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const response = event.data;
    if (response.jobId !== jobId || settled) return;
    if (response.type === "status") {
      callbacks.onStatus?.(response.stage, response.message);
      return;
    }
    settled = true;
    if (response.type === "error") callbacks.onError(response.message);
    else {
      callbacks.onComplete({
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
      });
    }
    worker.terminate();
  };

  worker.onerror = (event) => {
    if (settled) return;
    settled = true;
    callbacks.onError(event.message || "Drum timeline worker failed.");
    worker.terminate();
  };

  const channels = drumChannels.map((channel) => channel.slice());
  worker.postMessage({
    type: "detect-drums",
    jobId,
    channels,
    sampleRate,
    meter,
  }, channels.map((channel) => channel.buffer));

  return () => {
    settled = true;
    worker.terminate();
  };
}
