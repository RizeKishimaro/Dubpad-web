import { detect } from "@audio/beat";

type DetectionRequest = {
  type: "detect-audio";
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
  if (request.type !== "detect-audio") return;
  const { jobId, sampleRate, meter } = request;
  const send = (message: Record<string, unknown>) => scope.postMessage({ ...message, jobId });

  try {
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
      !Number.isInteger(meter) || meter < 2 || meter > 7) {
      throw new Error("Invalid sample rate or time signature.");
    }
    const samples = downmix(request.channels);
    if (samples.length < sampleRate * 2) throw new Error("Audio is too short for beat detection.");

    send({ type: "status", stage: "beat-grid", message: "Detecting the beat grid…" });
    const detected = detect(samples, { fs: sampleRate });
    const beats = Array.from(detected.beats).filter(Number.isFinite)
      .filter((time, index, all) => time >= 0 && time < samples.length / sampleRate &&
        (index === 0 || time > all[index - 1]));
    const onsets = Array.from(detected.onsets).filter(Number.isFinite);
    if (beats.length < meter * 2) {
      throw new Error("Not enough reliable beat markers to construct bars.");
    }

    send({ type: "status", stage: "bar-phase", message: "Finding bar starts from rhythmic accents…" });
    const beatFeatures = beats.map((time) => accentAt(samples, sampleRate, time));
    const phaseScores = Array.from({ length: meter }, (_, phase) => {
      const values = beatFeatures.filter((_value, index) => index % meter === phase);
      return values.length ? mean(values) : Number.NEGATIVE_INFINITY;
    });
    const ranked = phaseScores.map((score, phase) => ({ score, phase }))
      .sort((a, b) => b.score - a.score);
    const phase = ranked[0].phase;
    const baseline = mean(phaseScores.filter(Number.isFinite));
    const spread = Math.max(1e-9, Math.abs(baseline));
    const downbeatConfidence = Math.max(0, Math.min(1, (ranked[0].score - ranked[1].score) / spread));
    const downbeats = beats.filter((_time, index) => index % meter === phase);
    if (downbeats.length < 2) throw new Error("Could not identify at least two bar boundaries.");

    const duration = samples.length / sampleRate;
    const bars = downbeats.map((start, index) => {
      const end = downbeats[index + 1] ?? duration;
      return {
        number: index + 1,
        start,
        end,
        beats: beats.filter((beat) => beat >= start && beat < end),
      };
    });

    send({
      type: "complete",
      bpm: detected.bpm,
      beatConfidence: detected.confidence,
      downbeatConfidence,
      meter,
      phase,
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
  if (!channels.length) throw new Error("No audio channels were provided.");
  const frames = channels[0].length;
  if (!frames || channels.some((channel) => channel.length !== frames)) {
    throw new Error("Audio channels have inconsistent frame counts.");
  }
  const mono = new Float32Array(frames);
  const scale = 1 / channels.length;
  for (const channel of channels) {
    for (let frame = 0; frame < frames; frame++) mono[frame] += channel[frame] * scale;
  }
  return mono;
}

/** Measure beat-local attack energy, weighted toward kick/bass frequencies. */
function accentAt(samples: Float32Array, sampleRate: number, time: number) {
  const center = Math.max(1, Math.min(samples.length - 1, Math.round(time * sampleRate)));
  const window = Math.max(16, Math.round(sampleRate * 0.045));
  const beforeStart = Math.max(0, center - window);
  const afterEnd = Math.min(samples.length, center + window);
  let before = 0;
  let after = 0;
  let lowBefore = 0;
  let lowAfter = 0;
  let previousBefore = 0;
  let previousAfter = 0;
  for (let i = beforeStart; i < center; i++) {
    const value = samples[i];
    before += value * value;
    const low = i === beforeStart ? value : value * 0.18 + previousBefore * 0.82;
    lowBefore += low * low;
    previousBefore = low;
  }
  for (let i = center; i < afterEnd; i++) {
    const value = samples[i];
    after += value * value;
    const low = i === center ? value : value * 0.18 + previousAfter * 0.82;
    lowAfter += low * low;
    previousAfter = low;
  }
  const beforeRms = Math.sqrt(before / Math.max(1, center - beforeStart));
  const afterRms = Math.sqrt(after / Math.max(1, afterEnd - center));
  const lowBeforeRms = Math.sqrt(lowBefore / Math.max(1, center - beforeStart));
  const lowAfterRms = Math.sqrt(lowAfter / Math.max(1, afterEnd - center));
  return Math.max(0, afterRms - beforeRms) + 0.65 * Math.max(0, lowAfterRms - lowBeforeRms);
}

function mean(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

export {};
