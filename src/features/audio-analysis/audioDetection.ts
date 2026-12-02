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
 * Independent beat-grid detector. This deliberately does not call the previous
 * analysis client or the old downbeat model; bar phase is estimated from the
 * transient/low-frequency accent pattern on the detected beat grid.
 */
export function detectAudioTimeline(
  audio: AudioBuffer,
  meter: number,
  callbacks: DetectionCallbacks,
): () => void {
  if (!Number.isInteger(meter) || meter < 2 || meter > 7) {
    throw new Error("Meter must be an integer between 2 and 7.");
  }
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
    callbacks.onError(event.message || "Audio detection worker failed.");
    worker.terminate();
  };

  const channels = Array.from({ length: audio.numberOfChannels }, (_, index) =>
    audio.getChannelData(index).slice());
  worker.postMessage({
    type: "detect-audio",
    jobId,
    channels,
    sampleRate: audio.sampleRate,
    meter,
  }, channels.map((channel) => channel.buffer));

  return () => {
    settled = true;
    worker.terminate();
  };
}
