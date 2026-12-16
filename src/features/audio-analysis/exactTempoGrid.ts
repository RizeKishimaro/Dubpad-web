/**
 * Exact-tempo bar grid (Trello nj6pfG1L).
 *
 * The current finder (@audio/beat) returns an even grid at a whole-number BPM.
 * When a song's real tempo is e.g. 121.11, that grid slides ~250 ms off the
 * kick by the end of the song. This keeps one even grid (no warping) but finds
 * the real tempo and lines the beats up with the kick drum:
 *
 * 1. Kick curve: low-pass at 120 Hz, energy every 2.5 ms, rise in log energy.
 * 2. Tempo: within 1.5 BPM of the finder's BPM, the tempo whose beat grid the
 *    kick curve lines up with best (coarse 0.01 BPM, then 0.001 BPM).
 * 3. Start: where in the beat the kick hits pile up most. When another finder's
 *    beats are given (Beat This!), only within 40 ms of them: on busy drums
 *    (Jeigo) the hits pile up on every 16th and the strongest can be the wrong one.
 * 4. Refine: snap each beat line to the strongest kick within 40 ms and fit a
 *    straight line through those hits (outliers dropped). Done twice.
 * 5. Beat 1: the finder's downbeats in the first bars pick which of the four
 *    beats is beat 1 (the caller can override it, see drumsStemGrid.ts).
 *
 * Returns null when the fit isn't trustworthy; the caller keeps today's grid.
 */

export type ExactTempoGrid = {
  bpm: number;
  beats: number[];
  downbeats: number[];
  kicksUsed: number;
  medianKickMissMs: number;
};

const HOP_SECONDS = 0.0025;
const KICK_CUTOFF_HZ = 120;
const SEARCH_BPM = 1.5;
const SNAP_SECONDS = 0.04;
const MIN_KICK_RISE = 0.08;
const MIN_KICKS = 32;
const METER = 4;
const BEAT_ONE_BARS = 16;
const NEAR_BEATS_SECONDS = 0.04;

export function fitExactTempoGrid(
  samples: Float32Array,
  sampleRate: number,
  finderBpm: number,
  finderDownbeats: readonly number[],
  nearBeats?: readonly number[],
): ExactTempoGrid | null {
  if (!samples.length || sampleRate <= 0 || !(finderBpm > 0) || finderDownbeats.length < 2) return null;
  const { curve, hop } = kickCurve(samples, sampleRate);
  const frameSeconds = hop / sampleRate;

  // Only frames with a real rise take part in the tempo search: same answer,
  // far less work.
  const peakTimes: number[] = [];
  const peakWeights: number[] = [];
  for (let i = 0; i < curve.length; i++) {
    if (curve[i] > 0.02) {
      peakTimes.push(i * frameSeconds);
      peakWeights.push(curve[i]);
    }
  }
  if (peakTimes.length < MIN_KICKS) return null;

  let best = { strength: 0, bpm: finderBpm };
  const search = (from: number, to: number, step: number) => {
    for (let bpm = from; bpm <= to; bpm += step) {
      const period = 60 / bpm;
      let re = 0;
      let im = 0;
      for (let i = 0; i < peakTimes.length; i++) {
        const angle = (2 * Math.PI * peakTimes[i]) / period;
        re += peakWeights[i] * Math.cos(angle);
        im += peakWeights[i] * Math.sin(angle);
      }
      const strength = Math.hypot(re, im);
      if (strength > best.strength) {
        best = { strength, bpm };
      }
    }
  };
  search(finderBpm - SEARCH_BPM, finderBpm + SEARCH_BPM, 0.01);
  const coarse = best.bpm;
  search(coarse - 0.02, coarse + 0.02, 0.001);

  let beat = 60 / best.bpm;
  let offset = nearBeats?.length
    ? peakPhase(peakTimes, peakWeights, beat, frameSeconds, { phase: meanPhase(nearBeats, beat), within: NEAR_BEATS_SECONDS })
    : peakPhase(peakTimes, peakWeights, beat, frameSeconds);
  let kickTimes: number[] = [];
  let kickIndex: number[] = [];
  const duration = samples.length / sampleRate;
  const reach = Math.round(SNAP_SECONDS / frameSeconds);

  for (let pass = 0; pass < 2; pass++) {
    kickTimes = [];
    kickIndex = [];
    const firstLine = Math.ceil(-offset / beat);
    const lastLine = Math.floor((duration - offset) / beat);
    for (let line = firstLine; line <= lastLine; line++) {
      const centre = Math.round((offset + line * beat) / frameSeconds);
      const lo = Math.max(centre - reach, 0);
      const hi = Math.min(centre + reach + 1, curve.length);
      let bestFrame = -1;
      let bestRise = MIN_KICK_RISE;
      for (let f = lo; f < hi; f++) {
        if (curve[f] > bestRise) {
          bestRise = curve[f];
          bestFrame = f;
        }
      }
      if (bestFrame >= 0) {
        kickTimes.push(bestFrame * frameSeconds);
        kickIndex.push(line);
      }
    }
    if (kickTimes.length < MIN_KICKS) return null;
    for (let round = 0; round < 3; round++) {
      const line = fitLine(kickIndex, kickTimes);
      const residuals = kickTimes.map((t, i) => Math.abs(t - (line.intercept + line.slope * kickIndex[i])));
      const limit = 3 * median(residuals) + 0.005;
      const keep = residuals.map((r) => r < limit);
      kickTimes = kickTimes.filter((_, i) => keep[i]);
      kickIndex = kickIndex.filter((_, i) => keep[i]);
      if (kickTimes.length < MIN_KICKS) return null;
    }
    const line = fitLine(kickIndex, kickTimes);
    beat = line.slope;
    offset = mod(line.intercept, beat);
  }

  const bpm = 60 / beat;
  if (!Number.isFinite(bpm) || Math.abs(bpm - finderBpm) > SEARCH_BPM + 0.1) return null;

  // Beat 1: of the four beats, the one closest to the finder's downbeats at the
  // start of the song. Only the first bars count: the finder's grid is at a
  // whole-number BPM, so further on it can slide a whole beat or more away.
  const bar = beat * METER;
  const anchors = finderDownbeats.slice(0, BEAT_ONE_BARS);
  let beatOne = 0;
  let bestDistance = Infinity;
  for (let k = 0; k < METER; k++) {
    const start = offset + k * beat;
    let total = 0;
    for (const downbeat of anchors) {
      const d = mod(downbeat - start, bar);
      total += Math.min(d, bar - d);
    }
    if (total < bestDistance) {
      bestDistance = total;
      beatOne = k;
    }
  }

  // Same start rule as today's grid: first bar line near the finder's first downbeat.
  const firstDownbeatLine = mod(offset + beatOne * beat, bar);
  const startFrom = Math.max(0, finderDownbeats[0] - bar / 2);
  const firstDownbeat = firstDownbeatLine + Math.ceil((startFrom - firstDownbeatLine) / bar) * bar;
  const downbeats: number[] = [];
  for (let t = firstDownbeat; t < duration; t += bar) downbeats.push(t);
  const beats: number[] = [];
  for (let t = firstDownbeat; t < duration; t += beat) beats.push(t);

  const misses = kickTimes.map((t, i) => Math.abs(t - (offset + kickIndex[i] * beat)) * 1000);
  return {
    bpm,
    beats,
    downbeats,
    kicksUsed: kickTimes.length,
    medianKickMissMs: median(misses),
  };
}

/**
 * Where in the beat the low hits pile up most (5 ms wide). Not the average of
 * all hits: on busy drums (The Genie) the average lands between the kicks.
 */
function peakPhase(
  times: readonly number[],
  weights: readonly number[],
  beat: number,
  frameSeconds: number,
  near?: { phase: number; within: number },
) {
  const bins = Math.round(beat / frameSeconds);
  const histogram = new Float64Array(bins);
  for (let i = 0; i < times.length; i++) histogram[Math.floor(mod(times[i], beat) / frameSeconds) % bins] += weights[i];
  let bestBin = 0;
  let bestSum = -1;
  for (let bin = 0; bin < bins; bin++) {
    if (near) {
      const distance = mod(bin * frameSeconds - near.phase, beat);
      if (Math.min(distance, beat - distance) > near.within) continue;
    }
    let sum = 0;
    for (let k = -2; k <= 2; k++) sum += histogram[mod(bin + k, bins)];
    if (sum > bestSum) {
      bestSum = sum;
      bestBin = bin;
    }
  }
  return bestBin * frameSeconds;
}

/** Where in the beat a list of beat times sits on average (circular mean). */
function meanPhase(times: readonly number[], beat: number) {
  let re = 0;
  let im = 0;
  for (const time of times) {
    const angle = (2 * Math.PI * time) / beat;
    re += Math.cos(angle);
    im += Math.sin(angle);
  }
  return mod((Math.atan2(im, re) / (2 * Math.PI)) * beat, beat);
}

function kickCurve(samples: Float32Array, sampleRate: number) {
  // 4th-order Butterworth low-pass as two biquads (RBJ cookbook).
  const low = biquadLowPass(biquadLowPass(samples, sampleRate, KICK_CUTOFF_HZ, 0.5412), sampleRate, KICK_CUTOFF_HZ, 1.3066);
  const hop = Math.max(1, Math.round(sampleRate * HOP_SECONDS));
  const frames = Math.floor(low.length / hop);
  const curve = new Float32Array(frames);
  let previous = 0;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) sum += low[i] * low[i];
    const level = Math.log10(Math.sqrt(sum / hop) + 1e-5);
    curve[f] = f === 0 ? 0 : Math.max(level - previous, 0);
    previous = level;
  }
  return { curve, hop };
}

function biquadLowPass(input: Float32Array, sampleRate: number, cutoff: number, q: number) {
  const w0 = (2 * Math.PI * cutoff) / sampleRate;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  const b0 = (1 - cos) / 2 / a0;
  const b1 = (1 - cos) / a0;
  const b2 = b0;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  const output = new Float32Array(input.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x = input[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    output[i] = y;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
  }
  return output;
}

function fitLine(xs: readonly number[], ys: readonly number[]) {
  const n = xs.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i];
  }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  return { slope, intercept: (sy - slope * sx) / n };
}

function median(values: readonly number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mod(value: number, divisor: number) {
  return ((value % divisor) + divisor) % divisor;
}
