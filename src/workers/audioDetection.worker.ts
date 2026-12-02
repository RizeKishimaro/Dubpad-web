import { detect } from "@audio/beat";
import downbeat from "@audio/mir-downbeat";

type DetectionRequest = {
  type: "detect-drums";
  jobId: string;
  channels: Float32Array[];
  sampleRate: number;
  meter: number;
};

type WorkerScope = {
  onmessage: ((event: MessageEvent<DetectionRequest>) => void) | null;
  postMessage(message: unknown): void;
};

const scope = self as unknown as WorkerScope;

scope.onmessage = (event: MessageEvent<DetectionRequest>) => {
  const request = event.data;
  if (request.type !== "detect-drums") return;
  const { jobId, sampleRate, meter } = request;
  const send = (message: Record<string, unknown>) => scope.postMessage({ ...message, jobId });

  try {
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
      !Number.isInteger(meter) || meter < 2 || meter > 7) {
      throw new Error("Invalid drums sample rate or time signature.");
    }
    const samples = downmix(request.channels);
    const duration = samples.length / sampleRate;
    if (samples.length < sampleRate * 2) {
      throw new Error("The full drums stem is too short for beat detection.");
    }

    send({ type: "status", stage: "drum-beats", message: "Detecting beats across the complete drums stem…" });
    const beatResult = detect(samples, { fs: sampleRate });
    const beats = Array.from(beatResult.beats);
    const onsets = Array.from(beatResult.onsets);

    if (beats.length < meter * 2) {
      throw new Error("The drums stem did not produce enough whole-song beat markers.");
    }
    assertOrderedTimes(beats, duration, "beat");
    assertOrderedTimes(onsets, duration, "onset");

    send({ type: "status", stage: "drum-downbeats", message: "Detecting bar starts from the complete drums stem…" });
    const result = downbeat(samples, { beats, fs: sampleRate, meter });
    const downbeats = Array.from(result.downbeats);
    if (downbeats.length < 2) {
      throw new Error("Drum downbeat detection must return at least two complete bar boundaries.");
    }
    assertOrderedTimes(downbeats, duration, "downbeat");

    const bars = downbeats.map((start, index) => ({
      number: index + 1,
      start,
      end: downbeats[index + 1] ?? duration,
      beats: beats.filter((beat) => beat >= start && beat < (downbeats[index + 1] ?? duration)),
    }));

    send({
      type: "complete",
      bpm: beatResult.bpm,
      beatConfidence: beatResult.confidence,
      downbeatConfidence: result.confidence,
      meter: result.meter,
      phase: result.phase,
      beats,
      onsets,
      downbeats,
      bars,
      duration,
    });
  } catch (error) {
    send({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};

function downmix(channels: Float32Array[]) {
  if (!channels.length) throw new Error("The complete drums stem has no channels.");
  const frames = channels[0].length;
  if (!frames || channels.some((channel) => channel.length !== frames)) {
    throw new Error("Drums channels have inconsistent source frame counts.");
  }
  const mono = new Float32Array(frames);
  const scale = 1 / channels.length;
  for (const channel of channels) {
    for (let frame = 0; frame < frames; frame++) mono[frame] += channel[frame] * scale;
  }
  return mono;
}

function assertOrderedTimes(times: number[], duration: number, label: string) {
  let previous = -1;
  for (const time of times) {
    if (!Number.isFinite(time) || time < 0 || time >= duration || time <= previous) {
      throw new Error(`Detected ${label} markers must be finite, in range, and strictly increasing.`);
    }
    previous = time;
  }
}

export {};
