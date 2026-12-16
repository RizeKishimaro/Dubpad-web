

import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type RefObject } from "react";

import {
  setTimelineMarkerPosition,
  type BeatSnapMode,
  type TimelineMarkerKind,
  useProjectStore,
  useProjectStoreSelector,
} from "../../../stores/project.store";
import { audioEngine } from "../../audio-engine/AudioEngine";

import {
  getClipState,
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

import {
  barClickAction,
  dropFromBarSelection,
  getBarSelectionState,
  isMacPlatform,
  isSelectableBarRow,
  readPlatform,
  replaceStemSelection,
  toggleBarSelection,
  useIsClipSelected,
} from "../../../stores/selection.store";
import { consumePadDragClick } from "../../pad/padStore";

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

export function getWaveformPath(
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
export function ClipControls({
  clip,
  transport,
}: {
  clip: AudioClip;
  transport: TransportState;
}) {
  const canLink = canLinkClip(clip.id);

  // Group play: every bar and piece of a playing group shows as playing (Pause icon).
  const isGroupPiece = transport.groupClipIds[clip.stem]?.includes(clip.id) ?? false;

  const isInPlaybackSession =
    transport.playingClipIds.includes(clip.id) || isGroupPiece;

  const isPlaying =
    transport.isPlaying && isInPlaybackSession;

  const handlePlay = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!clip.padCopy) selectClip(clip.id);

    // Stop on a bar playing on its own.
    if (transport.playingClipIds.includes(clip.id)) {
      void audioEngine.toggleClip(clip.id);
      return;
    }

    // Stop on any bar or piece of a playing group: the one sounding finishes, then the group stops.
    if (isGroupPiece && audioEngine.isInPlayingGroup(clip.stem, clip.id)) {
      audioEngine.stopGroup(clip.stem, clip.id);
      return;
    }

    // Play on a bar or piece of a selection of two or more plays it as a
    // group, with the other stems' selections that aren't already playing.
    // One selected on its own plays like any single bar.
    const selection = getBarSelectionState();
    if (selection[clip.stem].length > 1 && selection[clip.stem].includes(clip.id)) {
      const requests = (Object.keys(selection) as StemName[])
        .filter((stem) => selection[stem].length > 1)
        .filter((stem) => stem === clip.stem ||
          !selection[stem].every((clipId) => audioEngine.isInPlayingGroup(stem, clipId)))
        .map((stem) => ({ stem, clipIds: selection[stem] }));
      void audioEngine.playGroups(requests, { stem: clip.stem, clipId: clip.id });
      return;
    }

    void audioEngine.toggleClip(clip.id);
  };

  const handleSplit = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!clip.padCopy) selectClip(clip.id);
    splitClip(clip.id);
    dropFromBarSelection(clip.stem, [clip.id]);
    audioEngine.stopRemovedClips();
  };

  const handleLink = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();

    if (canLink) {
      const pieces = getClipState().clips[clip.parentClipId ?? ""]?.childClipIds ?? [clip.id];
      linkClips(clip.id);
      dropFromBarSelection(clip.stem, pieces);
      audioEngine.stopRemovedClips();
    }
  };

  const handleLoop = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const enabled = !clip.loopEnabled;
    setClipLoop(clip.id, enabled);
    audioEngine.setClipLoop(clip.id, enabled);
    // In a playing group, Loop or Wait applies from the next time this one comes round.
    if (audioEngine.isInPlayingGroup(clip.stem, clip.id)) {
      audioEngine.retimeGroup(clip.stem);
    }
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
            ? "Loop: plays again straight away. Click to wait for the bar"
            : "Wait: plays at its place in the bar. Click to loop"
        }
        aria-label={
          clip.loopEnabled
            ? "Loop, switch to wait for the bar"
            : "Wait for the bar, switch to loop"
        }
        aria-pressed={clip.loopEnabled}
        onClick={handleLoop}
      >
        <span className="ui-glyph" style={{ "--icon": clip.loopEnabled ? "url(/icons/figma/btn-loop.svg)" : "url(/icons/figma/btn-forward-to-bar.svg)" } as CSSProperties} aria-hidden="true" />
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
export function ClipPlayhead({ clip, transport }: { clip: AudioClip; transport: TransportState }) {
  const element = useRef<HTMLDivElement>(null);
  const clipWidth = useRef(0);
  // Keep the latest props available to the frame renderer without tearing down
  // and re-registering it whenever transport state changes.
  const clipRef = useRef(clip);
  const transportRef = useRef(transport);
  clipRef.current = clip;
  transportRef.current = transport;

  useEffect(() => {
    const renderPosition = (position: number) => {
      const playhead = element.current;
      if (!playhead) return;

      const currentClip = clipRef.current;
      const currentTransport = getTransportState() ?? transportRef.current;
      const clipDuration = currentClip.endTime - currentClip.startTime;
      if (clipDuration <= 0) {
        playhead.style.opacity = "0";
        return;
      }

      // Group play: the playhead sweeps the bar or piece the group is
      // sounding, read from the master clock each frame.
      if (currentTransport.groupClipIds[currentClip.stem]?.includes(currentClip.id) &&
        !currentTransport.playingClipIds.includes(currentClip.id)) {
        const progress = audioEngine.getGroupProgress(currentClip.stem, currentClip.id, position);
        if (progress === null) {
          playhead.style.opacity = "0";
          return;
        }
        playhead.style.opacity = "1";
        playhead.style.transform = `translate3d(${progress * clipWidth.current}px, 0, 0)`;
        return;
      }

      // A bar or piece on Wait plays once a bar, at its place in the bar:
      // the playhead only shows while it sounds.
      const waitProgress = currentTransport.playingClipIds.includes(currentClip.id) && !currentClip.loopEnabled
        ? audioEngine.getPadProgress(currentClip.id, position)
        : undefined;
      if (waitProgress !== undefined) {
        playhead.style.opacity = waitProgress === null ? "0" : "1";
        if (waitProgress !== null) {
          playhead.style.transform = `translate3d(${waitProgress * clipWidth.current}px, 0, 0)`;
        }
        return;
      }

      const isPlayingThisClip = currentTransport.playingClipIds.includes(currentClip.id);
      const isSynchronizedClipAudition =
        currentTransport.mode === "clip" &&
        currentTransport.synchronizedAuditionStem === currentClip.stem &&
        currentTransport.synchronizedAuditionClipIds.includes(currentClip.id);
      const isActive = isPlayingThisClip || isSynchronizedClipAudition;
      const transportActive = currentTransport.isPlaying || currentTransport.isPaused;
      if (!isActive || !transportActive) {
        playhead.style.opacity = "0";
        return;
      }

      // Clip-local auditions start at their actual shared-clock origin;
      // arrangement playback follows the clip's timeline position.
      const localStart = (currentTransport as TransportState & {
        clipLocalPlaybackStartPositions?: Record<string, number>;
      }).clipLocalPlaybackStartPositions?.[currentClip.id];
      const elapsed = isSynchronizedClipAudition
        ? position
        : currentTransport.mode === "clip" && localStart !== undefined
          ? position - localStart
          : position - currentClip.startTime;

      if (!isSynchronizedClipAudition &&
        (elapsed < 0 || (!currentClip.loopEnabled && elapsed > clipDuration))) {
        playhead.style.opacity = "0";
        return;
      }

      const progress = currentClip.loopEnabled
        ? ((elapsed % clipDuration) + clipDuration) % clipDuration / clipDuration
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
  }, []);

  // Mount once for the lifetime of the waveform clip. Visibility is controlled
  // imperatively by the shared frame renderer, never by React transport state.
  return <div ref={element} className="arrangement-clip__playhead" style={{ opacity: 0 }} />;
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
export function SectionClip({
  clip,
  sectionStart,
  sectionEnd,
  channels,
  sectionId,
  transport,
  selectable,
  className,
  style,
  padId,
}: {
  clip: AudioClip;
  sectionStart: number;
  sectionEnd: number;
  channels?: Float32Array[];
  sectionId: string;
  transport: TransportState;
  /** Group play: Cmd/Ctrl+Click can add this bar to its stem's selection. */
  selectable: boolean;
  className?: string;
  style?: CSSProperties;
  /** Set when this bar is a pad placement, so it can be dragged around the pad. */
  padId?: string;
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
  const placed = style ?? (sectionDuration <= 0 ? null : {
    // UI copy: 1px in from the grid line on the left, 1px short of the next one.
    left: `calc(${((clip.startTime - sectionStart) / sectionDuration) * 100}% + 1px)`,
    width: `calc(${((clip.endTime - clip.startTime) / sectionDuration) * 100}% - 1px)`,
  });
  if (!placed) return null;

  return (
    <div
      ref={clipElement}
      className={`arrangement-clip arrangement-clip--${clip.stem} ${hasWaveform ? "" : "arrangement-clip--loading"} ${clip.parentClipId
          ? "arrangement-clip--split"
          : ""
        } ${className ?? ""}`}
      data-clip-id={clip.id}
      data-pad-id={padId}
      onClickCapture={(event) => {
        if (consumePadDragClick()) {
          event.stopPropagation();
          return;
        }
        // Group play: with Cmd (Mac) or Ctrl (Windows, Linux) held, the
        // tile's buttons do nothing; the click selects the tile instead.
        if (!selectable || clip.padCopy || !(event.target instanceof Element) ||
          !event.target.closest(".arrangement-clip__controls") ||
          barClickAction(event, isMacPlatform(readPlatform())) !== "toggle") return;

        event.stopPropagation();
        selectClip(clip.id);
        toggleBarSelection(clip.stem, clip.id);
      }}
      onClick={(event) => {
        if (!clip.padCopy) selectClip(clip.id);
        // Group play: a plain click makes this bar or piece its stem's only
        // selection. Cmd+Click (Mac) or Ctrl+Click (Windows, Linux) adds it
        // to its stem's selection, or takes it out. Other stems keep theirs.
        // Plain clicks on the tile's buttons never reach here.
        if (!selectable || clip.padCopy) return;

        const action = barClickAction(event, isMacPlatform(readPlatform()));
        if (action === "toggle") toggleBarSelection(clip.stem, clip.id);
        if (action === "select") replaceStemSelection(clip.stem, [clip.id]);
      }}
      style={placed}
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
 * Group play: the outline around a selected bar or piece, over the part of
 * the row it covers (0 to 100%). Each ring follows the selection on its own,
 * so selecting only redraws the rings that change.
 */
function BarSelectionRing({ stem, clipId, leftPercent, widthPercent }: {
  stem: StemName;
  clipId: string;
  leftPercent: number;
  widthPercent: number;
}) {
  const isSelected = useIsClipSelected(stem, clipId);

  return isSelected ? (
    <div
      className="arrangement-bar-selection"
      aria-hidden="true"
      style={{ left: `${leftPercent}%`, width: `calc(${widthPercent}% + 1px)` }}
    />
  ) : null;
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
  barCount,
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
  /** Number of bars in the song, for the first/last-bar rule. */
  barCount: number;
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
      data-stem={type}
    >
      {Array.from(
        { length: rowCount },
        (_, index) => {
          const row = index + 1;
          const rowClips = clipsByRow.get(row) ?? [];
          const barSectionId = rowClips[0]?.sectionId ?? null;
          const selectable = barSectionId !== null && isSelectableBarRow(index, barCount);

          return (
            <div
              className="arrangement-row"
              key={row}
              data-section-id={barSectionId ?? undefined}
              data-selectable={selectable ? "true" : undefined}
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
                const length = section ? section.endTime - section.startTime : 0;

                return section && length > 0 ? (
                  <BarSelectionRing
                    key={clip.id}
                    stem={stem}
                    clipId={clip.id}
                    leftPercent={((clip.startTime - section.startTime) / length) * 100}
                    widthPercent={((clip.endTime - clip.startTime) / length) * 100}
                  />
                ) : null;
              })}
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
                      selectable={selectable}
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
  selectionBoxRef,
}: {
  processingProgress: number | null;
  /** Group play drag box, positioned by useBarSelectionDrag. */
  selectionBoxRef?: RefObject<HTMLDivElement | null>;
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
  ).filter(clip => clip.active && !clip.padCopy);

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
  const rowCount = project.status === "separating"
    ? Math.max(21, orderedSectionIds.length)
    : Math.max(1, orderedSectionIds.length);

  return (
    <section
      className={`arrangement-grid ${project.status === "separating" ? "is-processing" : ""}`}
      aria-label="Song arrangement"
      style={{
        "--arrangement-rows": rowCount,
      } as CSSProperties}
    >
      <div
        className="arrangement-grid__row-numbers"
        aria-hidden="true"
      >
        {Array.from(
          { length: rowCount },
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
            barCount={orderedSectionIds.length}
          />
        ))}
      </div>

      <div
        ref={selectionBoxRef}
        className="arrangement-selection-box"
        aria-hidden="true"
        hidden
      />
    </section>
  );
}
