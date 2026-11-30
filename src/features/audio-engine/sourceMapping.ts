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

/** Convert an integer frame position between sample clocks without changing time. */
export function mapSourceSampleRate(sample: number, sourceRate: number, bufferRate: number): number | null {
  if (!Number.isSafeInteger(sample) || sample < 0 || !Number.isSafeInteger(sourceRate) || sourceRate <= 0 ||
    !Number.isSafeInteger(bufferRate) || bufferRate <= 0) return null;
  const mapped = Math.round(sample * bufferRate / sourceRate);
  return Number.isSafeInteger(mapped) ? mapped : null;
}

/**
 * Map a global timeline position into a section-local AudioBuffer coordinate.
 * `sourceStartSample` is the buffer frame corresponding to `clipStartTime`;
 * buffer-local frames are advanced using the buffer clock, never by changing
 * playback rate to compensate for a mismatched clip duration.
 */
export function mapTimelineToClipSource({
  timelinePosition,
  clipStartTime,
  sourceStartSample,
  bufferSampleRate,
  bufferLength,
}: ClipSourceMappingInput): ClipSourceMapping | null {
  if (![timelinePosition, clipStartTime, sourceStartSample, bufferSampleRate, bufferLength]
    .every(Number.isFinite) || bufferSampleRate <= 0 || bufferLength <= 0) {
    return null;
  }

  const relativeFrames = Math.round(
    Math.max(0, timelinePosition - clipStartTime) * bufferSampleRate,
  );
  const sourceOffsetSamples = Math.round(sourceStartSample) + relativeFrames;
  if (sourceOffsetSamples < 0) return null;

  return {
    sourceOffsetSamples,
    sourceOffsetSeconds: sourceOffsetSamples / bufferSampleRate,
  };
}

/** Return true when source frames span the clip's timeline duration at 1×. */
export function sourceRangeMatchesTimeline(
  sourceStartSample: number,
  sourceEndSample: number,
  timelineStart: number,
  timelineEnd: number,
  sampleRate: number,
): boolean {
  if (![sourceStartSample, sourceEndSample, timelineStart, timelineEnd, sampleRate]
    .every(Number.isFinite) || sampleRate <= 0) {
    return false;
  }
  const sourceDuration = (sourceEndSample - sourceStartSample) / sampleRate;
  const timelineDuration = timelineEnd - timelineStart;
  return sourceEndSample > sourceStartSample && timelineDuration > 0 &&
    Math.abs(sourceDuration - timelineDuration) <= 1 / sampleRate;
}
