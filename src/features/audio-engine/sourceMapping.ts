export type ClipSourceMappingInput = {
  timelinePosition: number;
  clipStartTime: number;
  sourceStartSample: number;
  bufferSampleRate: number;
  bufferLength: number;
};

export type ClipSourceMapping = {
  sourceOffsetSamples: number;
  sourceOffsetSeconds: number;
};

function validRate(rate: number): boolean {
  return Number.isSafeInteger(rate) && rate > 0;
}

/** Convert a source-frame boundary to another sample clock without changing its time. */
export function mapSourceSampleRate(sample: number, sourceRate: number, bufferRate: number): number | null {
  if (!Number.isSafeInteger(sample) || sample < 0 || !validRate(sourceRate) || !validRate(bufferRate)) return null;
  const mapped = Math.round(sample * bufferRate / sourceRate);
  return Number.isSafeInteger(mapped) ? mapped : null;
}

/**
 * Map the shared arrangement clock to an AudioBuffer frame.
 *
 * Timeline deltas are quantized exactly once on the AudioBuffer clock. Buffer
 * origins are section-local; sourceStartSample identifies the clip's first
 * frame in that decoded buffer. No latency or processing-time compensation is
 * part of this mapping.
 */
export function mapTimelineToClipSource({
  timelinePosition,
  clipStartTime,
  sourceStartSample,
  bufferSampleRate,
  bufferLength,
}: ClipSourceMappingInput): ClipSourceMapping | null {
  if (![timelinePosition, clipStartTime, sourceStartSample, bufferSampleRate, bufferLength]
    .every(Number.isFinite) || !validRate(bufferSampleRate) ||
    !Number.isSafeInteger(sourceStartSample) || sourceStartSample < 0 ||
    !Number.isSafeInteger(bufferLength) || bufferLength <= 0) return null;

  const relativeFrames = Math.round(Math.max(0, timelinePosition - clipStartTime) * bufferSampleRate);
  const sourceOffsetSamples = sourceStartSample + relativeFrames;
  if (!Number.isSafeInteger(sourceOffsetSamples) || sourceOffsetSamples < sourceStartSample ||
    sourceOffsetSamples > bufferLength) return null;

  return {
    sourceOffsetSamples,
    sourceOffsetSeconds: sourceOffsetSamples / bufferSampleRate,
  };
}

/** Validate clip and timeline durations using integer source frames. */
export function sourceRangeMatchesTimeline(
  sourceStartSample: number,
  sourceEndSample: number,
  timelineStart: number,
  timelineEnd: number,
  sampleRate: number,
): boolean {
  if (![sourceStartSample, sourceEndSample, timelineStart, timelineEnd].every(Number.isFinite) ||
    !validRate(sampleRate) || !Number.isSafeInteger(sourceStartSample) ||
    !Number.isSafeInteger(sourceEndSample)) return false;
  if (sourceEndSample <= sourceStartSample || timelineEnd <= timelineStart) return false;
  const sourceDurationFrames = sourceEndSample - sourceStartSample;
  const expectedDurationFrames = Math.round((timelineEnd - timelineStart) * sampleRate);
  return Math.abs(sourceDurationFrames - expectedDurationFrames) <= 1;
}

/** Derive seconds from an integer source frame, never from an independent ms offset. */
export function sampleToTimelineSeconds(sample: number, sampleRate: number): number {
  if (!Number.isSafeInteger(sample) || sample < 0 || !validRate(sampleRate)) {
    throw new Error("Invalid source sample timeline coordinate.");
  }
  return sample / sampleRate;
}

/** Assert that one section is a valid half-open range on the master source clock. */
export function assertSourceRange(
  startSample: number,
  endSample: number,
  sampleRate: number,
  frameCount: number,
): void {
  if (!Number.isSafeInteger(startSample) || !Number.isSafeInteger(endSample) ||
    !validRate(sampleRate) || !Number.isSafeInteger(frameCount) ||
    startSample < 0 || endSample <= startSample || endSample > frameCount) {
    throw new Error("Invalid source-sample range.");
  }
}
