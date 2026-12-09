

import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";

import {
  setTimelineMarkerPosition,
  type BeatSnapMode,
  type TimelineMarkerKind,
  useProjectStore,
  useProjectStoreSelector,
} from "../../../stores/project.store";
import { audioEngine } from "../../audio-engine/AudioEngine";

import {
  useClipStore,
  splitClip,
  linkClips,
  selectClip,
  canLinkClip,
  setClipLoop,
  type AudioClip,
} from "../../../stores/clip.store";

import {
  useTransportStore,
  getTransportState,
  registerTransportFrameRenderer,
  type TransportState,
} from "../../../stores/transport.store";

import type { TrackType } from "./TrackHeader";
import type { StemName } from "../../stem-separation/chunkEngine";
import { markArrangementRender } from "./arrangementMetrics";

import "./ArrangementGrid.css";

const TRACKS: TrackType[] = [
  "drums",
  "bass",
  "other",
  "vocals",
];

const TRACK_LABELS: Record<TrackType, string> = {
  drums: "DRUMS",
  bass: "BASS",
  other: "OTHER",
  vocals: "VOCALS",
};

const waveformCache = new WeakMap<Float32Array, Map<string, string>>();

function getWaveformPath(
  channel: Float32Array,
  width = 180,
  height = 44,
  samples = 90,
  rangeStart = 0,
  rangeEnd = channel.length,
): string {
  if (!channel.length || rangeEnd <= rangeStart) return "";
  const cacheKey = `${width}:${height}:${samples}:${rangeStart}:${rangeEnd}`;
  let paths = waveformCache.get(channel);
  if (!paths) {
    paths = new Map();
    waveformCache.set(channel, paths);
  }
  const cached = paths.get(cacheKey);
  if (cached) return cached;

  const center = height / 2;
  const step = (rangeEnd - rangeStart) / samples;
  const points: string[] = [];

  for (let i = 0; i < samples; i++) {
    const start = rangeStart + Math.floor(i * step);
    const end = Math.min(
      rangeEnd,
      Math.max(start + 1, rangeStart + Math.floor((i + 1) * step)),
    );

    let peak = 0;

    for (let j = start; j < end; j++) {
      peak = Math.max(peak, Math.abs(channel[j]));
    }

    const x = (i / samples) * width;
    const amplitude = Math.max(1, peak * center * 0.9);

    points.push(
      `M ${x.toFixed(2)} ${(center - amplitude).toFixed(2)}`,
      `L ${x.toFixed(2)} ${(center + amplitude).toFixed(2)}`,
    );
  }

  const path = points.join(" ");
  paths.set(cacheKey, path);
  return path;
}

/**
 * Individual clip controls.
 *
 * Every clip can play or pause independently.
 * Global pause/resume is handled by the main transport.
 */
function ClipControls({
  clip,
  transport,
}: {
  clip: AudioClip;
  transport: TransportState;
}) {
  const canLink = canLinkClip(clip.id);

  const isInPlaybackSession =
    transport.playingClipIds.includes(clip.id);

  const isPlaying =
    transport.isPlaying && isInPlaybackSession;

  const handlePlay = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    selectClip(clip.id);

    void audioEngine.toggleClip(clip.id);
  };

  const handleSplit = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    selectClip(clip.id);
    splitClip(clip.id);
  };

  const handleLink = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();

    if (canLink) {
      linkClips(clip.id);
    }
  };

  const handleLoop = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const enabled = !clip.loopEnabled;
    setClipLoop(clip.id, enabled);
    audioEngine.setClipLoop(clip.id, enabled);
  };

  return (
    <div
      className="arrangement-clip__controls"
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className={`clip-control clip-control--play ${isInPlaybackSession ? "is-active" : ""}`}
        title={
          isPlaying
            ? "Pause this clip"
            : isInPlaybackSession
              ? "Remove clip from paused playback"
              : "Play this clip"
        }
        aria-label={
          isPlaying
            ? "Pause clip"
            : "Play clip"
        }
        aria-pressed={isInPlaybackSession}
        onPointerEnter={() => { void audioEngine.prepareClip(clip.id).catch(() => undefined); }}
        onFocus={() => { void audioEngine.prepareClip(clip.id).catch(() => undefined); }}
        onClick={handlePlay}
      >
        {isPlaying
          ? <span className="ui-glyph ui-glyph--pause" aria-hidden="true" />
          : <span className="ui-glyph" style={{ "--icon": "url(/icons/figma/btn-play.svg)" } as CSSProperties} aria-hidden="true" />}
      </button>

      <div className="arrangement-clip__tools">
      <button
        type="button"
        className="clip-control clip-control--cut"
        title="Cut clip in half"
        aria-label="Cut clip in half"
        onClick={handleSplit}
      >
        <span className="ui-glyph" style={{ "--icon": "url(/icons/figma/btn-scissors.svg)" } as CSSProperties} aria-hidden="true" />
      </button>

      {canLink && (
      <button
        type="button"
        className="clip-control clip-control--link"
        title="Link clips"
        aria-label="Link clips"
        onClick={handleLink}
      >
        <span className="ui-glyph" style={{ "--icon": "url(/icons/figma/btn-link.svg)" } as CSSProperties} aria-hidden="true" />
      </button>
      )}

      <button
        type="button"
        className={`clip-control clip-control--loop ${clip.loopEnabled ? "is-active" : ""}`}
        title={
          clip.loopEnabled
            ? "Disable loop"
            : "Enable loop"
        }
        aria-label={
          clip.loopEnabled
            ? "Disable clip loop"
            : "Enable clip loop"
        }
        aria-pressed={clip.loopEnabled}
        onClick={handleLoop}
      >
        <span className="ui-glyph" style={{ "--icon": "url(/icons/figma/btn-loop.svg)" } as CSSProperties} aria-hidden="true" />
      </button>
      </div>
    </div>
  );
}

/**
 * Calculate the playhead position inside an individual clip.
 *
 * The position always comes from the shared global transport clock.
 */
function ClipPlayhead({ clip, transport }: { clip: AudioClip; transport: TransportState }) {
  const element = useRef<HTMLDivElement>(null);
  const clipWidth = useRef(0);
  const [hasPlayed, setHasPlayed] = useState(false);
  const isInPlaybackSession = transport.playingClipIds.includes(clip.id);
  const clipDuration = clip.endTime - clip.startTime;
  // A synchronized same-stem audition is one shared playback session. Keep
  // every clip playhead on that stem mounted while the session is active,
  // even if an individual clip is stopped or reaches its own end first.
  // Only clips explicitly enrolled in this synchronized audition may
  // share its visual clock. Matching the stem alone incorrectly animates
  // unrelated or manually stopped clips on the same instrument.
  const isSynchronizedClipAudition =
    transport.mode === "clip" &&
    transport.synchronizedAuditionStem === clip.stem &&
    transport.synchronizedAuditionClipIds.includes(clip.id) &&
    transport.playingClipIds.length > 0;
  const visible = (isInPlaybackSession || isSynchronizedClipAudition) &&
    (transport.isPlaying || transport.isPaused) && clipDuration > 0;

  useEffect(() => {
    if (!visible) return;
    // Keep the final playhead position mounted after a non-looping source ends.
    // The transport clears playingClipIds/mode on completion, but the clip UI
    // should retain the last rendered position until the next playback.
    setHasPlayed(true);
    const renderPosition = (position: number) => {
      const playhead = element.current;
      if (!playhead) return;

      // Transport shutdown publishes a final state and then resets its shared
      // frame position to zero. Ignore those teardown frames so the playhead
      // remains at the last audible position instead of snapping to zero or
      // being hidden by the now-inactive clip-local timeline.
      const currentTransport = getTransportState();
      if (hasPlayed && !currentTransport.isPlaying && !currentTransport.isPaused &&
        currentTransport.mode === null) return;

      const localPlaybackStart = transport.clipLocalPlaybackStartPositions[clip.id];
      const elapsed = isSynchronizedClipAudition
        ? position
        : transport.mode === "clip" && localPlaybackStart !== undefined
          ? position - localPlaybackStart
          : position - clip.startTime;
      // A looping clip remains in range after its first pass. Hide only
      // before its start, or after the end of a non-looping clip.
      if (!isSynchronizedClipAudition &&
        (elapsed < 0 || (!clip.loopEnabled && elapsed > clipDuration))) {
        playhead.style.opacity = "0";
        return;
      }
      // In a synchronized audition, keep the playhead parked at the clip end
      // rather than disappearing when a shorter clip finishes before its peers.
      const progress = clip.loopEnabled
        ? (elapsed % clipDuration) / clipDuration
        : Math.max(0, Math.min(1, elapsed / clipDuration));
      playhead.style.opacity = "1";
      playhead.style.transform = `translate3d(${progress * clipWidth.current}px, 0, 0)`;
    };
    const parent = element.current?.parentElement;
    const measureWidth = () => { clipWidth.current = parent?.clientWidth ?? 0; };
    measureWidth();
    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(measureWidth);
    if (parent) resizeObserver?.observe(parent);
    const unregister = registerTransportFrameRenderer(renderPosition);
    return () => {
      unregister();
      resizeObserver?.disconnect();
    };
  }, [clip.startTime, clipDuration, clip.loopEnabled, visible, isSynchronizedClipAudition, hasPlayed, transport.mode, transport.clipLocalPlaybackStartPositions[clip.id]]);

  return visible || hasPlayed
    ? <div ref={element} className="arrangement-clip__playhead" />
    : null;
}

function getWaveformPathFromPeaks(
  peaks: number[],
  width = 180,
  height = 44,
): string {
  if (!peaks.length) return "";
  const center = height / 2;
  const points: string[] = [];
  peaks.forEach((peak, index) => {
    const x = (index / peaks.length) * width;
    const amplitude = Math.max(1, Math.min(1, peak) * center * 0.9);
    points.push(
      `M ${x.toFixed(2)} ${(center - amplitude).toFixed(2)}`,
      `L ${x.toFixed(2)} ${(center + amplitude).toFixed(2)}`,
    );
  });
  return points.join(" ");
}

/**
 * Individual waveform clip.
 */
function SectionClip({
  clip,
  sectionStart,
  sectionEnd,
  channels,
  sectionId,
  transport,
}: {
  clip: AudioClip;
  sectionStart: number;
  sectionEnd: number;
  channels?: Float32Array[];
  sectionId: string;
  transport: TransportState;
}) {
  const channel = channels?.[0];
  const [serverPeaks, setServerPeaks] = useState<number[] | null>(null);
  const clipElement = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (channel || serverPeaks) return;
    const element = clipElement.current;
    if (!element) return;
    let cancelled = false;
    let requested = false;
    const load = () => {
      if (requested || cancelled) return;
      requested = true;
      void audioEngine.getServerWaveformPeaks(sectionId, clip.stem, 90)
        .then((peaks) => { if (!cancelled && peaks) setServerPeaks(peaks); })
        .catch((error) => console.warn("[Waveform] Could not load server segment peaks", {
          sectionId, stem: clip.stem, error,
        }));
    };
    if (typeof IntersectionObserver === "undefined") {
      load();
      return () => { cancelled = true; };
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        load();
        observer.disconnect();
      }
    }, { rootMargin: "160px 240px" });
    observer.observe(element);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [channel, clip.stem, sectionId, serverPeaks]);

  const path = channel
    ? getWaveformPath(channel, 180, 44, 90, clip.sourceStartSample, clip.sourceEndSample)
    : getWaveformPathFromPeaks(serverPeaks ?? []);
  const hasWaveform = Boolean(channel || serverPeaks?.length);

  const sectionDuration = sectionEnd - sectionStart;

  if (sectionDuration <= 0) return null;

  const leftPercent =
    ((clip.startTime - sectionStart) / sectionDuration) * 100;

  const widthPercent =
    ((clip.endTime - clip.startTime) / sectionDuration) * 100;

  return (
    <div
      ref={clipElement}
      className={`arrangement-clip arrangement-clip--${clip.stem} ${hasWaveform ? "" : "arrangement-clip--loading"} ${clip.parentClipId
          ? "arrangement-clip--split"
          : ""
        }`}
      data-clip-id={clip.id}
      onClick={() => selectClip(clip.id)}
      style={{
        // UI copy: 1px in from the grid line on the left, 1px short of the next one.
        left: `calc(${leftPercent}% + 1px)`,
        width: `calc(${widthPercent}% - 1px)`,
      }}
    >
      <ClipPlayhead clip={clip} transport={transport} />

      {hasWaveform ? <svg
        className="arrangement-clip__waveform"
        viewBox="0 0 180 44"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <path d={path} />
      </svg> : <span className="arrangement-clip__loading-wave" aria-label="Loading waveform" />}

      <span className="arrangement-clip__label">
        {clip.splitDepth > 0
          ? `1/${2 ** clip.splitDepth}`
          : `${clip.startTime.toFixed(1)}s`}
      </span>

      <ClipControls
        clip={clip}
        transport={transport}
      />
    </div>
  );
}

function BeatMarkers({
  startSample,
  endSample,
  sampleRate,
  beats,
  downbeats,
  snapMode,
  snapTargets,
}: {
  startSample: number;
  endSample: number;
  sampleRate: number;
  beats: Array<{ original: number; sample: number }>;
  downbeats: Array<{ original: number; sample: number; bar: number }>;
  snapMode: BeatSnapMode;
  snapTargets: number[];
}) {
  const duration = endSample - startSample;
  if (duration <= 0 || sampleRate <= 0) return null;

  const renderMarker = (
    kind: TimelineMarkerKind,
    originalSample: number,
    sample: number,
    label?: string,
  ) => {
    if (sample < startSample || sample >= endSample) return null;
    const leftPercent = ((sample - startSample) / duration) * 100;
    const time = (pointerX: number, row: HTMLElement) => {
      const bounds = row.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (pointerX - bounds.left) / bounds.width));
      const target = Math.round(startSample + ratio * duration);
      const snappedTarget = snapMode === "off" || !snapTargets.length
        ? target
        : snapTargets.reduce((closest, candidate) =>
            Math.abs(candidate - target) < Math.abs(closest - target) ? candidate : closest,
          snapTargets[0]);
      setTimelineMarkerPosition(
        kind,
        originalSample,
        Math.max(startSample, Math.min(endSample - 1, snappedTarget)),
      );
    };
    return (
      <button
        key={`${kind}:${originalSample}`}
        type="button"
        className={`timeline-marker timeline-marker--${kind}`}
        style={{ left: `${leftPercent}%` }}
        role="slider"
        aria-label={label ? `Bar ${label} downbeat marker` : "Beat marker"}
        aria-valuemin={startSample}
        aria-valuemax={endSample}
        aria-valuenow={sample}
        title={label ? `Bar ${label} · drag to adjust` : `Beat · drag to adjust`}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (event.buttons !== 1) return;
          const row = event.currentTarget.closest(".arrangement-row");
          if (row instanceof HTMLElement) time(event.clientX, row);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const step = event.shiftKey ? sampleRate : Math.max(1, Math.round(sampleRate / 100));
          setTimelineMarkerPosition(
            kind,
            originalSample,
            Math.max(startSample, Math.min(endSample - 1, sample + (event.key === "ArrowRight" ? step : -step))),
          );
        }}
      >
        {label && <span className="timeline-marker__label">{label}</span>}
      </button>
    );
  };

  return (
    <div className="timeline-markers" aria-label="Master beat grid">
      {beats.map((beat) => renderMarker("beat", beat.original, beat.sample))}
      {downbeats.map((beat) => renderMarker("downbeat", beat.original, beat.sample, String(beat.bar)))}
    </div>
  );
}

/**
 * One arrangement column.
 */
function TrackColumn({
  type,
  clips,
  sections,
  selectedClipId,
  transport,
  rowCount,
  sectionRowById,
  beats,
  downbeats,
  sampleRate,
  snapMode,
  snapTargets,
  processing,
  processingProgress,
}: {
  type: TrackType;
  clips: AudioClip[];
  sections: ReturnType<typeof useProjectStore>["completedSections"];
  selectedClipId: string | null;
  transport: TransportState;
  rowCount: number;
  sectionRowById: Map<string, number>;
  beats: Array<{ original: number; sample: number }>;
  downbeats: Array<{ original: number; sample: number; bar: number }>;
  sampleRate: number;
  snapMode: BeatSnapMode;
  snapTargets: number[];
  processing: boolean;
  processingProgress: number | null;
}) {
  const stem = type as StemName;

  const clipsByRow = new Map<number, AudioClip[]>();

  for (const clip of clips) {
    const section = sections[clip.sectionId];

    if (!section) continue;

    const row = sectionRowById.get(clip.sectionId);
    if (row === undefined) continue;
    const rowClips = clipsByRow.get(row) ?? [];

    rowClips.push(clip);
    clipsByRow.set(row, rowClips);
  }

  return (
    <div
      className={`arrangement-track arrangement-track--${type}`}
      aria-label={`${TRACK_LABELS[type]} arrangement`}
    >
      {Array.from(
        { length: rowCount },
        (_, index) => {
          const row = index + 1;
          const rowClips = clipsByRow.get(row) ?? [];

          return (
            <div
              className="arrangement-row"
              key={row}
            >
              {processing && rowClips.length === 0 && (
                <div
                  className={`arrangement-loading-cell arrangement-loading-cell--${type}`}
                  data-loading-row={row}
                  style={{
                    "--loading-delay": `${(type === "other" ? 0.864 : type === "vocals" ? 1.632 : 0) + (row - 1) * 0.168}s`,
                  } as CSSProperties}
                  aria-label={`${TRACK_LABELS[type]} stem processing`}
                  data-testid={`processing-track-${type}`}
                >
                  {processingProgress !== null && (
                    <span style={{ width: `${processingProgress}%` }} />
                  )}
                </div>
              )}
              {projectMarkerSection(sections, clipsByRow, row, beats, downbeats, sampleRate, snapMode, snapTargets)}
              {rowClips.map((clip) => {
                const section = sections[clip.sectionId];

                if (!section) return null;

                return (
                  <div
                    className={
                      selectedClipId === clip.id
                        ? "arrangement-clip-wrapper is-selected"
                        : "arrangement-clip-wrapper"
                    }
                    key={clip.id}
                  >
                    <SectionClip
                      clip={clip}
                      sectionStart={section.startTime}
                      sectionEnd={section.endTime}
                      channels={section.stems[stem]}
                      sectionId={section.id}
                      transport={transport}
                    />
                  </div>
                );
              })}
            </div>
          );
        },
      )}
    </div>
  );
}

function projectMarkerSection(
  sections: ReturnType<typeof useProjectStore>["completedSections"],
  clipsByRow: Map<number, AudioClip[]>,
  row: number,
  beats: Array<{ original: number; sample: number }>,
  downbeats: Array<{ original: number; sample: number; bar: number }>,
  sampleRate: number,
  snapMode: BeatSnapMode,
  snapTargets: number[],
) {
  const clip = clipsByRow.get(row)?.[0];
  const section = clip ? sections[clip.sectionId] : null;
  if (!section) return null;
  return (
    <BeatMarkers
      startSample={section.startSample}
      endSample={section.endSample}
      sampleRate={sampleRate}
      beats={beats}
      downbeats={downbeats}
      snapMode={snapMode}
      snapTargets={snapTargets}
    />
  );
}

/**
 * Main arrangement grid.
 */
export function ArrangementGrid({
  processingProgress,
}: {
  processingProgress: number | null;
}) {
  markArrangementRender();
  const project = useProjectStoreSelector((state) => ({
    sections: state.sections,
    completedSections: state.completedSections,
    masterTimeline: state.masterTimeline,
    beatMarkerGrid: state.beatMarkerGrid,
    timelineCorrections: state.timelineCorrections,
    downbeatPhaseOffsetSamples: state.downbeatPhaseOffsetSamples,
    beatSnapMode: state.beatSnapMode,
    status: state.status,
  }));
  const clipState = useClipStore();
  const transport = useTransportStore();

  const activeClips = Object.values(
    clipState.clips,
  ).filter(clip => clip.active);

  const timeline = project.masterTimeline;
  const markerGrid = project.beatMarkerGrid ?? (timeline ? {
    sampleRate: timeline.sampleRate,
    beatSamples: timeline.beatSamples,
    downbeatSamples: timeline.downbeatSamples,
  } : null);
  const beats = markerGrid?.beatSamples.map((original) => ({
    original,
    sample: project.timelineCorrections[`beat:${original}`] ?? original,
  })) ?? [];
  const downbeats = markerGrid?.downbeatSamples.map((original, index) => ({
    original,
    sample: project.timelineCorrections[`downbeat:${original}`]
      ?? original + project.downbeatPhaseOffsetSamples,
    bar: index + 1,
  })) ?? [];
  const snapTargets = project.beatSnapMode === "bar"
    ? downbeats.map((beat) => beat.sample)
    : beats.map((beat) => beat.sample);
  const renderedSections = Object.fromEntries(project.sections.map((section) => [section.id, project.completedSections[section.id] ?? {
    ...section,
    sampleRate: markerGrid?.sampleRate ?? timeline?.sampleRate ?? 0,
    stems: { drums: [], bass: [], other: [], vocals: [] },
  }])) as typeof project.completedSections;

  // Timeline section indexes are musical bar positions (for example 1, 5, 9),
  // not visual row numbers. Build compact rows from the actual active sections.
  const orderedSectionIds = [...new Set(activeClips.map((clip) => clip.sectionId))]
    .filter((sectionId) => Boolean(renderedSections[sectionId]))
    .sort((a, b) =>
      renderedSections[a].startTime - renderedSections[b].startTime
    );
  const sectionRowById = new Map(
    orderedSectionIds.map((sectionId, index) => [sectionId, index + 1]),
  );
  const isLoadingPreview = project.status === "separating" && activeClips.length === 0;
  const rowCount = project.status === "separating"
    ? Math.max(21, orderedSectionIds.length)
    : Math.max(1, orderedSectionIds.length);

  return (
    <section
      className={`arrangement-grid ${project.status === "separating" ? "is-processing" : ""} ${isLoadingPreview ? "is-loading-preview" : ""}`}
      aria-label="Song arrangement"
      style={{
        "--arrangement-rows": isLoadingPreview ? 22 : rowCount,
      } as CSSProperties}
    >
      <div
        className="arrangement-grid__row-numbers"
        aria-hidden="true"
      >
        {Array.from(
          { length: isLoadingPreview ? 23 : rowCount },
          (_, index) => (
            <span key={index}>
              {String(index + 1).padStart(2, "0")}
            </span>
          ),
        )}
      </div>

      <div className="arrangement-grid__columns">
        {TRACKS.map((track) => (
          <TrackColumn
            key={track}
            type={track}
            clips={activeClips.filter(
              clip => clip.stem === track,
            )}
            sections={renderedSections}
            selectedClipId={clipState.selectedClipId}
            transport={transport}
            rowCount={rowCount}
            sectionRowById={sectionRowById}
            beats={beats}
            downbeats={downbeats}
            sampleRate={markerGrid?.sampleRate ?? 0}
            snapMode={project.beatSnapMode}
            snapTargets={snapTargets}
            processing={project.status === "separating"}
            processingProgress={processingProgress}
          />
        ))}
      </div>
      {isLoadingPreview && (
        <div className="arrangement-loading-footer" aria-hidden="true">
          <span>DUB<br />PAD</span>
        </div>
      )}
    </section>
  );
}
