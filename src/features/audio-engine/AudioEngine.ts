

import {
  getAudioContext,
  getAudioContextDiagnostics,
  resumeAudioContext,
} from "./AudioContextManager";

import { getProjectState } from "../../stores/project.store";
import type { SeparatedSection } from "../stem-separation/separationScheduler";
import type { StemName } from "../stem-separation/chunkEngine";
import {
  mapSourceSampleRate,
  mapTimelineToClipSource,
  sourceRangeMatchesTimeline,
} from "./sourceMapping";
import { selectSynchronizedPlaybackGroup } from "./playbackGroup";
import {
  buildBarGrid,
  loopLength,
  nextBarLine,
  placeInBar,
  repeatIndexAt,
  repeatStart,
  type BarGrid,
} from "./barGrid";
import {
  BAR_LINE_TOLERANCE_SECONDS,
  firstEvent,
  followingEvent,
  orderGroupPieces,
  startAt,
  stopIndex,
  type SequenceEvent,
  type SequenceItem,
} from "./barList";

import {
  getClipState,
  type AudioClip,
} from "../../stores/clip.store";

import {
  getTransportState,
  updateTransport,
  resetTransport,
  publishTransportFrame,
  type PlaybackMode,
  type TransportState,
} from "../../stores/transport.store";

type PlaybackDebugState =
  | "idle" | "loading" | "buffering" | "playing" | "extending"
  | "stalled" | "stopped" | "ended" | "failed" | "cancelled";

type PlaybackDebugEvent = {
  at: number; clipId: string; state: PlaybackDebugState; reason: string;
  generation: number; details?: Record<string, unknown>;
};

type SharedTransportClock = {
  groupId: string;
  sourcePositionFrames: number;
  sampleRate: number;
  playing: boolean;
  scheduledContextTime: number;
  playbackGeneration: number;
  loopBoundaries?: { startFrame: number; endFrame: number };
};

/**
 * Where a pad piece sits on the master clock. Repeat k starts at
 * `start + k * length` (master-timeline seconds), computed, never accumulated.
 */
type PadPlan = {
  start: number;
  /** Time from one repeat to the next: its share of a bar on Loop, whole bars on Wait. */
  length: number;
  /** First repeat to play; later than 0 after a resume mid-loop. */
  firstIndex: number;
  /** Last repeat to play: Infinity (the song's first and last bars play once). */
  lastIndex: number;
  /** Wait (>|): it plays at its place in the bar, once a bar. Loop: again straight away. */
  wait: boolean;
  /** Its share of a master bar, seconds. */
  share: number;
  /** Its place in its bar, seconds after the bar line. */
  offset: number;
  /** A bar line of this piece's bars: they are `barAnchor + k * master bar`. */
  barAnchor: number;
};

/** One playing pad piece: many one-shot sources, one record, one gain node. */
type PadPlayback = PadPlan & {
  clipId: string;
  stem: StemName;
  buffer: AudioBuffer;
  /** Offset of the piece's first frame in its buffer, seconds. */
  sourceStart: number;
  /** Audio played per repeat: at most one loop length. */
  playLength: number;
  nextIndex: number;
  queued: Map<AudioBufferSourceNode, number>;
  /** Where recent repeats started (master seconds), for the Wait playhead. */
  recentStarts: number[];
  mix: GainNode;
  diagnosticAnalyser: AnalyserNode | null;
  diagnosticSilence: GainNode | null;
  generation: number;
};

/** One bar or piece of a group, loaded and ready to play. */
type GroupItem = {
  clipId: string;
  buffer: AudioBuffer;
  /** Offset of its first frame in its buffer, seconds. */
  sourceStart: number;
  /** Audio played each time: at most its length. */
  playLength: number;
  /** Its share of a master bar, seconds. */
  length: number;
  /** Its place in its bar, seconds after the bar line. */
  offset: number;
};

/**
 * Where a group sits on the master clock. Plays are worked out one after
 * another from `next` (see barList): Loop items join with no gap, Wait items
 * at their place in the bar. Bar lines are `barAnchor + k * barLength`.
 */
type GroupPlan = {
  stem: StemName;
  items: GroupItem[];
  barAnchor: number;
  /** One master bar, seconds. */
  barLength: number;
  /** The next play to queue (on a paused plan: the one to resume with). */
  next: SequenceEvent;
  /** Last play to hear: Infinity until Stop. */
  lastIndex: number;
  /** Master position where something else takes over this stem; Infinity if none. */
  cutAt: number;
};

/** One playing group: one-shot sources per play, one gain node. */
type GroupPlayback = GroupPlan & {
  /** Plays queued or heard lately, oldest first: for the playhead, Stop and Loop changes. */
  history: SequenceEvent[];
  queued: Map<AudioBufferSourceNode, SequenceEvent>;
  mix: GainNode;
  generation: number;
};

/** Repeats are queued at least this far ahead, whatever the piece size. */
const PAD_LOOKAHEAD_SECONDS = 2;
/** Top-up timer. A timer, not requestAnimationFrame, so hidden tabs keep it. */
const PAD_TOPUP_INTERVAL_MS = 250;
/** A press never lands on a bar line closer than this. */
const PAD_MINIMUM_LEAD_SECONDS = 0.03;

class AudioEngine {
  private sources = new Map<string, AudioBufferSourceNode>();
  /** Bounded development-only lifecycle history. */
  private playbackDebugStates = new Map<string, {
    state: PlaybackDebugState; reason: string; updatedAt: number; details?: Record<string, unknown>;
  }>();
  private playbackDebugEvents: PlaybackDebugEvent[] = [];
  private lastStopReason: { at: number; clipId?: string; reason: string; details?: Record<string, unknown> } | null = null;
  private readonly maxPlaybackDebugEvents = 150;
  private sourceMixNodes = new Map<string, {
    stem: StemName;
    node: GainNode;
    diagnosticAnalyser: AnalyserNode | null;
    diagnosticSilence: GainNode | null;
  }>();
  private sourceSchedules = new Map<string, {
    scheduledTime: number;
    sourceOffset: number;
    playbackRate: number;
    sourceStart: number;
    sourceEnd: number;
    loop: boolean;
    timelinePositionAtStart: number;
    groupId: string;
    generation: number;
    clipGeneration: number;
  }>();
  private preparedBuffers = new Map<string, AudioBuffer>();
  private remoteBufferKeys = new Set<string>();
  private readonly maxRemoteBuffers = 24;
  /** Decoded remote WAV parts, shared by playback, prefetch, and waveforms. */
  private partBuffers = new Map<string, AudioBuffer>();
  private partLoads = new Map<string, Promise<AudioBuffer>>();
  private partTickets = new Map<string, { priority: number }>();
  /** Source-sample ranges copied into each remote stem buffer. */
  private sourceCoverage = new Map<string, Array<{ start: number; end: number }>>();
  /** Buffer-frame ranges copied into each remote stem buffer. */
  private bufferCoverage = new Map<string, Array<{ start: number; end: number }>>();
  private bufferLocks = new Map<string, Promise<void>>();
  private partSlots = 0;
  private readonly maxPartSlots = 6;
  private partWaiters: Array<{ ticket: { priority: number }; resolve: () => void }> = [];
  private clipExtensions = new Set<string>();
  private trailingSources = new Map<string, Set<AudioBufferSourceNode>>();
  private trailingMix = new Map<AudioBufferSourceNode, {
    stem: StemName;
    node: GainNode;
    diagnosticAnalyser: AnalyserNode | null;
    diagnosticSilence: GainNode | null;
  }>();
  private loadMetrics = {
    cacheHits: 0,
    cacheMisses: 0,
    partRequests: 0,
    dedupedPartRequests: 0,
    queueWaitMs: 0,
  };
  private activeClipIds = new Set<string>();
  private schedulingClipIds = new Set<string>();
  private schedulingSectionIds = new Set<string>();
  private sectionRetryAt = new Map<string, number>();
  private sectionRetryCount = new Map<string, number>();
  private localPlaybackClipIds = new Set<string>();
  private synchronizedAuditionStem: StemName | null = null;
  /** Exact clips participating in the current same-stem audition. */
  private synchronizedAuditionClipIds = new Set<string>();
  private pausedLocalOffsets = new Map<string, number>();
  private padPlaybacks = new Map<string, PadPlayback>();
  /** Pad plans kept across a global pause, so resume comes back in phase. */
  private pausedPads = new Map<string, PadPlan>();
  private padTimer: ReturnType<typeof setTimeout> | null = null;
  /** Playing groups. A stem has two only while one takes over from the other. */
  private groupPlaybacks = new Set<GroupPlayback>();
  /** Group plans kept across a global pause, so resume comes back in phase. */
  private pausedGroups: GroupPlan[] = [];
  /** Latest group request per stem: a newer one cancels an older one still loading. */
  private pendingGroupRequests = new Map<StemName, number>();
  private barGridCache: { bars: unknown; grid: BarGrid | null } | null = null;
  private mutedStems = new Set<StemName>();
  private soloedStems = new Set<StemName>();
  private allTracksMuted = false;
  private globalArrangementLoop = false;

  private mode: PlaybackMode = null;
  /** One frame-anchored clock for the currently loaded split/project group. */
  private groupClock: SharedTransportClock | null = null;
  private duration = 0;

  private animationFrame = 0;
  private sectionSchedulerTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private clipGenerationSequence = 0;
  private clipPlaybackGenerations = new Map<string, number>();
  private requestSequence = 0;
  private pendingClipRequests = new Map<string, number>();
  private globallyPaused = false;
  private lastPlaybackStart: Record<string, number | string | null> | null = null;
  private frameMetrics = {
    frames: 0,
    droppedFrames: 0,
    maxGapMs: 0,
    fps: 0,
    lastFrameAt: 0,
    windowStartAt: 0,
    windowFrames: 0,
  };
  private longTaskMetrics = { count: 0, totalMs: 0, maxMs: 0 };
  private longTaskObserver: PerformanceObserver | null = null;
  private lastBufferPreparation: Record<string, number | string> | null = null;

  constructor() {
    if (import.meta.env?.DEV && typeof PerformanceObserver !== "undefined" &&
      PerformanceObserver.supportedEntryTypes.includes("longtask")) {
      this.longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.longTaskMetrics.count++;
          this.longTaskMetrics.totalMs += entry.duration;
          this.longTaskMetrics.maxMs = Math.max(this.longTaskMetrics.maxMs, entry.duration);
        }
      });
      this.longTaskObserver.observe({ type: "longtask", buffered: true });
    }
  }

  /** Prepare each section once, as it arrives from the separation worker. */
  prepareSection(section: SeparatedSection) {
    const context = getAudioContext();
    const stems: StemName[] = ["drums", "bass", "other", "vocals"];

    for (const stem of stems) {
      const key = `${section.id}:${stem}`;
      if (this.preparedBuffers.has(key)) continue;

      const channels = section.stems[stem];
      if (!channels?.length || !channels[0]?.length) continue;

      const startedAt = performance.now();
      const frameCount = channels[0].length;
      if (frameCount <= 0) continue;
      if (channels.some((channel) => channel.length !== frameCount)) {
        throw new Error(
          `Cannot prepare ${stem} section ${section.id}: channel frame counts differ.`,
        );
      }

      const buffer = context.createBuffer(
        Math.min(2, channels.length),
        frameCount,
        section.sampleRate,
      );
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        buffer.getChannelData(channel).set(channels[channel].subarray(0, frameCount));
      }
      this.preparedBuffers.set(key, buffer);

      if (import.meta.env.DEV) {
        console.debug("[Audio timing] buffer prepared", {
          stem,
          sectionId: section.id,
          sectionStartTime: section.startTime,
          sectionEndTime: section.endTime,
          sampleRate: buffer.sampleRate,
          duration: buffer.duration,
          frames: buffer.length,
          channels: buffer.numberOfChannels,
          sourceSampleRate: section.sampleRate,
          sourceFrameCount: section.endSample - section.startSample,
          expectedDurationSeconds: (section.endSample - section.startSample) / section.sampleRate,
          durationDifferenceMs: (buffer.duration - (section.endSample - section.startSample) / section.sampleRate) * 1000,
          channelFrames: channels.map((channel) => channel.length),
          preparationMs: performance.now() - startedAt,
        });
      }
    }
  }

  clearPreparedBuffers() {
    this.preparedBuffers.clear();
    this.remoteBufferKeys.clear();
    this.partBuffers.clear();
    this.partLoads.clear();
    this.partTickets.clear();
    this.sourceCoverage.clear();
    this.bufferCoverage.clear();
    this.clipExtensions.clear();
  }

  private recordPlaybackDebug(
    clipId: string, state: PlaybackDebugState, reason: string, details?: Record<string, unknown>,
  ) {
    if (!import.meta.env.DEV) return;
    const at = performance.now();
    const event: PlaybackDebugEvent = {
      at, clipId, state, reason, generation: this.generation,
      ...(details ? { details } : {}),
    };
    this.playbackDebugStates.set(clipId, { state, reason, updatedAt: at, ...(details ? { details } : {}) });
    this.playbackDebugEvents.push(event);
    if (this.playbackDebugEvents.length > this.maxPlaybackDebugEvents) {
      this.playbackDebugEvents.splice(0, this.playbackDebugEvents.length - this.maxPlaybackDebugEvents);
    }
    if (state === "stopped" || state === "stalled" || state === "failed" || state === "cancelled") {
      this.lastStopReason = { at, clipId, reason, ...(details ? { details } : {}) };
    }
    console[state === "failed" || state === "stalled" ? "warn" : "debug"](
      "[Audio State]", { clipId, state, reason, generation: this.generation, ...details },
    );
  }

  /** Browser E2E diagnostics; production callers receive no PCM metadata. */
  getDiagnostics() {
    if (!import.meta.env.DEV) return null;

    const context = getAudioContext();
    return {
      audioContextCurrentTime: context.currentTime,
      globalTimelinePosition: this.getPosition(),
      audibleTimelinePosition: this.getAudiblePosition(),
      reportedOutputLatencyMs: (() => {
        const context = getAudioContext();
        const baseLatency = Number.isFinite(context.baseLatency) ? Math.max(0, context.baseLatency) : 0;
        const outputLatency = Number.isFinite(context.outputLatency) ? Math.max(0, context.outputLatency) : 0;
        return (baseLatency + outputLatency) * 1000;
      })(),
      transportGroup: this.groupClock ? {
        groupId: this.groupClock.groupId,
        sampleRate: this.groupClock.sampleRate,
        sourcePositionFrames: Math.round(this.getPosition() * this.groupClock.sampleRate),
        anchorSourcePositionFrames: this.groupClock.sourcePositionFrames,
        playing: this.groupClock.playing,
        scheduledContextTime: this.groupClock.scheduledContextTime,
        playbackGeneration: this.groupClock.playbackGeneration,
        loopBoundaries: this.groupClock.loopBoundaries ?? null,
      } : null,
      activeSourceCount: this.sources.size,
      playbackStates: Object.fromEntries(this.playbackDebugStates),
      recentPlaybackEvents: [...this.playbackDebugEvents],
      lastStopReason: this.lastStopReason,
      activeExtensions: [...this.clipExtensions],
      trailingSourceCounts: Object.fromEntries(
        [...this.trailingSources].map(([clipId, sources]) => [clipId, sources.size]),
      ),
      activeClipIds: [...this.activeClipIds],
      schedulingClipIds: [...this.schedulingClipIds],
      pausedClipOffsets: Object.fromEntries(this.pausedLocalOffsets),
      clipPlaybackGenerations: Object.fromEntries(this.clipPlaybackGenerations),
      pendingRemoteLoads: this.partLoads.size,
      activeRemoteLoads: this.partSlots,
      waitingRemoteLoads: this.partWaiters.length,
      remoteLoadMetrics: { ...this.loadMetrics },
      activeSources: [...this.sourceMixNodes].map(([clipId, source]) => ({
        clipId,
        stem: source.stem,
        effectiveGain: this.effectiveStemGain(source.stem),
        renderedSamples: source.diagnosticAnalyser
          ? (() => {
            const samples = new Float32Array(source.diagnosticAnalyser!.fftSize);
            source.diagnosticAnalyser!.getFloatTimeDomainData(samples);
            return Array.from(samples);
          })()
          : null,
      })),
      activeSchedules: [...this.sourceSchedules].map(([clipId, schedule]) => {
        const clip = getClipState().clips[clipId];
        const sampleRate = clip ? this.getClipBuffer(clip)?.sampleRate ?? 0 : 0;
        return {
          clipId,
          stem: clip?.stem,
          scheduledContextTime: schedule.scheduledTime,
          bufferSampleRate: sampleRate,
          sourceOffsetSeconds: schedule.sourceOffset,
          sourceOffsetSamples: Math.round(schedule.sourceOffset * sampleRate),
          sourceStartSeconds: schedule.sourceStart,
          sourceEndSeconds: schedule.sourceEnd,
          looping: schedule.loop,
          timelinePositionAtStart: schedule.timelinePositionAtStart,
          groupId: schedule.groupId,
          playbackGeneration: schedule.generation,
          clipPlaybackGeneration: schedule.clipGeneration,
        };
      }),
      preparedBuffers: [...this.preparedBuffers].map(([key, buffer]) => ({
        key,
        sampleRate: buffer.sampleRate,
        duration: buffer.duration,
        length: buffer.length,
      })),
      preparedBufferBytes: [...this.preparedBuffers.values()].reduce(
        (total, buffer) => total + buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT,
        0,
      ),
      memory: (() => {
        const memory = (performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
        return memory ? { usedJSHeapSize: memory.usedJSHeapSize, totalJSHeapSize: memory.totalJSHeapSize } : null;
      })(),
      audioContext: getAudioContextDiagnostics(),
      playbackStart: this.lastPlaybackStart,
      bufferPreparation: this.lastBufferPreparation,
      frameMetrics: { ...this.frameMetrics, lastFrameAt: 0 },
      longTaskMetrics: { ...this.longTaskMetrics },
    };
  }

  private getPosition(): number {
    if (this.mode === null) return 0;

    const context = getAudioContext();
    if (!this.groupClock) return 0;
    if (this.globallyPaused || context.state !== "running") {
      return this.groupClock.sourcePositionFrames / this.groupClock.sampleRate;
    }
    return this.getPositionAtContextTime(context.currentTime);
  }

  /**
   * Position currently reaching the output device, for visual transport only.
   * AudioContext.currentTime is the render clock, not the moment samples become
   * audible at the speakers. Keep scheduling and source mapping on getPosition().
   */
  private getAudiblePosition(): number {
    const clock = this.groupClock;
    const context = getAudioContext();
    if (!clock || !clock.playing || this.globallyPaused ||
      context.state !== "running") {
      return clock ? clock.sourcePositionFrames / clock.sampleRate : 0;
    }

    // Prefer the browser's output timestamp: it maps the audio currently
    // reaching the output device to both AudioContext time and performance time.
    // This is more accurate than adding baseLatency/outputLatency, which can
    // be estimates and may not reflect the actual device/output pipeline.
    const outputTimestamp = context.getOutputTimestamp?.();
    const hasOutputTimestamp = outputTimestamp &&
      Number.isFinite(outputTimestamp.contextTime) &&
      Number.isFinite(outputTimestamp.performanceTime) &&
      outputTimestamp.performanceTime > 0;
    let outputContextTime: number;

    if (hasOutputTimestamp) {
      // Use the latest timestamp that the browser reports as reaching the
      // output device. Extrapolating it with performance.now() can move the
      // visual clock ahead when a browser/device returns a delayed timestamp.
      outputContextTime = outputTimestamp.contextTime;
    } else {
      const baseLatency = Number.isFinite(context.baseLatency)
        ? Math.max(0, context.baseLatency)
        : 0;
      const outputLatency = Number.isFinite(context.outputLatency)
        ? Math.max(0, context.outputLatency)
        : 0;
      outputContextTime = context.currentTime - baseLatency - outputLatency;
    }

    const elapsed = Math.max(0, outputContextTime - clock.scheduledContextTime);
    let frame = clock.sourcePositionFrames + Math.round(elapsed * clock.sampleRate);

    if (clock.loopBoundaries && frame >= clock.loopBoundaries.endFrame) {
      const { startFrame, endFrame } = clock.loopBoundaries;
      frame = startFrame + ((frame - startFrame) % (endFrame - startFrame));
    }
    return frame / clock.sampleRate;
  }

  /** Resolve an AudioContext time against the group's integer frame anchor. */
  private getPositionAtContextTime(contextTime: number): number {
    const clock = this.groupClock;
    if (!clock) return 0;
    if (!clock.playing || this.globallyPaused) {
      return clock.sourcePositionFrames / clock.sampleRate;
    }
    const elapsed = Math.max(0, contextTime - clock.scheduledContextTime);
    let frame = clock.sourcePositionFrames + Math.round(elapsed * clock.sampleRate);
    if (clock.loopBoundaries && frame >= clock.loopBoundaries.endFrame) {
      const { startFrame, endFrame } = clock.loopBoundaries;
      frame = startFrame + ((frame - startFrame) % (endFrame - startFrame));
    }
    return frame / clock.sampleRate;
  }

  private getGroupId(): string {
    return getProjectState().backendProjectId ?? "active-project";
  }

  private getTimelineSampleRate(): number {
    const project = getProjectState();
    const rate = project.masterTimeline?.sampleRate ??
      Object.values(project.completedSections)[0]?.sampleRate ??
      getAudioContext().sampleRate;
    return Number.isSafeInteger(rate) && rate > 0 ? rate : getAudioContext().sampleRate;
  }

  private freezeGroupClock(): number {
    const position = this.getPosition();
    if (this.groupClock) {
      this.groupClock.sourcePositionFrames = Math.round(position * this.groupClock.sampleRate);
      this.groupClock.scheduledContextTime = getAudioContext().currentTime;
      this.groupClock.playing = false;
      this.groupClock.playbackGeneration = this.generation;
    }
    return position;
  }

  private advanceClipGeneration(clipId: string): number {
    const generation = ++this.clipGenerationSequence;
    this.clipPlaybackGenerations.set(clipId, generation);
    return generation;
  }

  private isCurrentClipGeneration(clipId: string, generation: number): boolean {
    return this.clipPlaybackGenerations.get(clipId) === generation;
  }

  private getArrangementDuration(): number {
    const clips = Object.values(getClipState().clips)
      .filter(clip => clip.active);

    return clips.length
      ? Math.max(...clips.map(clip => clip.endTime))
      : 0;
  }

  private getClipBuffer(clip: AudioClip): AudioBuffer | null {
    const key = `${clip.sectionId}:${clip.stem}`;
    const buffer = this.preparedBuffers.get(key);
    if (!buffer) return null;
    // A remote buffer is only "ready" for callers that play the whole clip
    // once every source sample the clip spans has been copied in.
    if (this.remoteBufferKeys.has(key) &&
      !this.coversSourceRange(key, clip.sourceStartSample, clip.sourceEndSample)) return null;
    return buffer;
  }

  /** Warm the audible source range before an intentional pointer/keyboard activation. */
  async prepareClip(clipId: string) {
    const clip = getClipState().clips[clipId];
    if (!clip?.active || this.getClipBuffer(clip)) return;
    const timelinePosition = this.mode === null ? clip.startTime : this.getPosition();
    if (this.audibleRangeReady(clip, timelinePosition)) return;
    await this.getClipBufferAsync(clip, { full: false, priority: 1, timelinePosition, reason: "prepare" });
  }

  /** Warm only the active arrangement window; never fetch the whole project. */
  async prepareArrangementWindow(position = this.mode === null ? 0 : this.getPosition()) {
    const clips = Object.values(getClipState().clips).filter((clip) =>
      clip.active && clip.endTime > position && clip.startTime <= position + 3,
    );
    await Promise.all(clips.map((clip) => this.prepareClip(clip.id)));
  }

  /**
   * Return normalized peak amplitudes for drawing a lightweight clip waveform.
   * Reuses the same lazy decoded segment cache as playback, so the browser does
   * not download a second copy of a segment just to render its waveform.
   */
  async getServerWaveformPeaks(
    sectionId: string,
    stem: StemName,
    sampleCount = 90,
  ): Promise<number[] | null> {
    const section = getProjectState().completedSections[sectionId];
    const source = section?.serverStems?.[stem];
    if (!section || !source) return null;

    const clip: AudioClip = {
      id: `waveform:${sectionId}:${stem}`,
      stem,
      sectionId,
      sourceStartSample: 0,
      sourceEndSample: source.frames,
      startTime: section.startTime,
      endTime: section.endTime,
      parentClipId: null,
      childClipIds: [],
      splitDepth: 0,
      active: true,
      loopEnabled: false,
    };
    const buffer = await this.getClipBufferAsync(clip, { full: true, priority: 2, reason: "waveform" });
    if (!buffer || buffer.length === 0) return null;

    const channel = buffer.getChannelData(0);
    const peaks: number[] = [];
    const count = Math.max(1, Math.floor(sampleCount));
    for (let i = 0; i < count; i++) {
      const start = Math.floor((i / count) * channel.length);
      const end = Math.max(start + 1, Math.floor(((i + 1) / count) * channel.length));
      let peak = 0;
      for (let frame = start; frame < Math.min(end, channel.length); frame++) {
        peak = Math.max(peak, Math.abs(channel[frame]));
      }
      peaks.push(peak);
    }
    return peaks;
  }

  private touchRemoteBuffer(key: string) {
    if (!this.remoteBufferKeys.has(key)) return;
    this.remoteBufferKeys.delete(key);
    this.remoteBufferKeys.add(key);
  }

  private coversSourceRange(key: string, startSample: number, endSample: number): boolean {
    const ranges = this.sourceCoverage.get(key);
    if (!ranges?.length || endSample <= startSample) return false;
    let cursor = startSample;
    for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
      if (range.end <= cursor) continue;
      if (range.start > cursor) return false;
      cursor = Math.max(cursor, range.end);
      if (cursor >= endSample) return true;
    }
    return cursor >= endSample;
  }

  private sourceSampleForTimeline(clip: AudioClip, timelinePosition: number): number {
    const source = getProjectState().completedSections[clip.sectionId]?.serverStems?.[clip.stem];
    const rate = source?.sampleRate ?? this.getTimelineSampleRate();
    const elapsedFrames = Math.max(0, Math.round((timelinePosition - clip.startTime) * rate));
    return Math.min(clip.sourceEndSample - 1, clip.sourceStartSample + elapsedFrames);
  }

  private audibleRangeReady(clip: AudioClip, timelinePosition: number): boolean {
    const key = `${clip.sectionId}:${clip.stem}`;
    const buffer = this.preparedBuffers.get(key);
    if (!buffer) return false;
    if (!this.remoteBufferKeys.has(key)) return true;
    return this.coversSourceRange(key, this.sourceSampleForTimeline(clip, timelinePosition),
      this.sourceSampleForTimeline(clip, timelinePosition) + 1);
  }

  /** How far contiguous decoded audio extends from a buffer frame, inclusive of that frame. */
  private contiguousCoverageEnd(key: string, fromFrame: number, bufferLength: number): number {
    if (!this.remoteBufferKeys.has(key)) return bufferLength;
    const ranges = this.bufferCoverage.get(key);
    if (!ranges?.length) return fromFrame;
    let cursor = fromFrame;
    for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
      if (range.end < cursor) continue;
      if (range.start > cursor + 1) break;
      cursor = Math.max(cursor, range.end);
    }
    return cursor;
  }

  private async acquirePartSlot(ticket: { priority: number }): Promise<() => void> {
    if (this.partSlots < this.maxPartSlots) {
      this.partSlots++;
    } else {
      await new Promise<void>((resolve) => {
        this.partWaiters.push({ ticket, resolve });
        this.partWaiters.sort((a, b) => a.ticket.priority - b.ticket.priority);
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.partWaiters.sort((a, b) => a.ticket.priority - b.ticket.priority);
      const next = this.partWaiters.shift();
      if (next) next.resolve();
      else this.partSlots = Math.max(0, this.partSlots - 1);
    };
  }

  private loadDecodedPart(
    part: { url: string; channels: number },
    priority: number,
    stem: StemName,
    sectionId: string,
  ): Promise<AudioBuffer> {
    const cached = this.partBuffers.get(part.url);
    if (cached) {
      this.loadMetrics.cacheHits++;
      return Promise.resolve(cached);
    }
    const pending = this.partLoads.get(part.url);
    const ticket = this.partTickets.get(part.url);
    if (pending && ticket) {
      this.loadMetrics.dedupedPartRequests++;
      ticket.priority = Math.min(ticket.priority, priority);
      return pending;
    }
    this.loadMetrics.cacheMisses++;
    this.loadMetrics.partRequests++;
    const created = { priority };
    this.partTickets.set(part.url, created);
    const load = (async () => {
      const queueStartedAt = performance.now();
      const release = await this.acquirePartSlot(created);
      const queueMs = performance.now() - queueStartedAt;
      this.loadMetrics.queueWaitMs += queueMs;
      const fetchStartedAt = performance.now();
      try {
        const response = await fetch(part.url);
        if (!response.ok) {
          throw new Error(`Could not fetch ${stem} segment ${sectionId} (${response.status}).`);
        }
        const bytes = await response.arrayBuffer();
        const fetchMs = performance.now() - fetchStartedAt;
        const decodeStartedAt = performance.now();
        const decoded = await getAudioContext().decodeAudioData(bytes);
        const decodeMs = performance.now() - decodeStartedAt;
        if (decoded.numberOfChannels !== part.channels) {
          throw new Error(`Decoded ${stem} segment channel count does not match its manifest.`);
        }
        this.partBuffers.set(part.url, decoded);
        if (import.meta.env.DEV) {
          console.debug("[Audio performance] stem part decoded", {
            stem, sectionId, url: part.url, priority, queueMs, fetchMs, decodeMs,
            bytes: bytes.byteLength,
          });
        }
        return decoded;
      } finally {
        release();
        if (this.partTickets.get(part.url) === created) this.partTickets.delete(part.url);
      }
    })();
    this.partLoads.set(part.url, load);
    void load.then(
      () => { if (this.partLoads.get(part.url) === load) this.partLoads.delete(part.url); },
      () => { if (this.partLoads.get(part.url) === load) this.partLoads.delete(part.url); },
    );
    return load;
  }

  private async withBufferLock<T>(key: string, task: () => Promise<T> | T): Promise<T> {
    const previous = this.bufferLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.bufferLocks.set(key, previous.then(() => gate));
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
    }
  }

  private rememberCoverage(key: string, sourceStart: number, sourceEnd: number, frameStart: number, frameEnd: number) {
    const sourceRanges = this.sourceCoverage.get(key) ?? [];
    sourceRanges.push({ start: sourceStart, end: sourceEnd });
    this.sourceCoverage.set(key, sourceRanges);
    const frameRanges = this.bufferCoverage.get(key) ?? [];
    frameRanges.push({ start: frameStart, end: frameEnd });
    this.bufferCoverage.set(key, frameRanges);
  }

  private async getClipBufferAsync(
    clip: AudioClip,
    options?: { priority?: number; timelinePosition?: number; full?: boolean; reason?: string },
  ): Promise<AudioBuffer | null> {
    const key = `${clip.sectionId}:${clip.stem}`;
    const full = options?.full !== false;
    const local = this.preparedBuffers.get(key);
    if (local && !this.remoteBufferKeys.has(key)) return local;
    const source = getProjectState().completedSections[clip.sectionId]?.serverStems?.[clip.stem];
    if (!source) return local ?? null;

    const timelinePosition = options?.timelinePosition ?? clip.startTime;
    const focusSample = this.sourceSampleForTimeline(clip, timelinePosition);
    if (!full && this.audibleRangeReady(clip, timelinePosition)) {
      this.touchRemoteBuffer(key);
      return this.preparedBuffers.get(key) ?? null;
    }
    if (full && this.getClipBuffer(clip)) {
      this.touchRemoteBuffer(key);
      return this.preparedBuffers.get(key) ?? null;
    }

    const preparationStartedAt = performance.now();
    for (let index = 0; index < source.parts.length; index++) {
      const part = source.parts[index];
      const previousPart = source.parts[index - 1];
      if (previousPart && part.startSample !== previousPart.endSample) {
        throw new Error(`Server stem block ${clip.sectionId} has a gap or overlap between source segments.`);
      }
      if (part.sampleRate !== source.sampleRate || part.endSample - part.startSample !== part.frames) {
        throw new Error(`Server stem block ${clip.sectionId} has inconsistent source-frame metadata.`);
      }
    }
    const wanted = full
      ? source.parts
      : source.parts.filter((part) => focusSample >= part.startSample && focusSample < part.endSample);
    if (!wanted.length) return null;

    const priority = options?.priority ?? (full ? 1 : 0);
    const decodedParts = await Promise.all(wanted.map(async (part) => {
      const decoded = await this.loadDecodedPart(part, priority, clip.stem, clip.sectionId);
      return { part, decoded };
    }));

    return this.withBufferLock(key, () => {
      const context = getAudioContext();
      const sourceOriginSample = source.parts[0]?.startSample ?? 0;
      const totalFrames = mapSourceSampleRate(source.frames, source.sampleRate, context.sampleRate);
      if (totalFrames === null || totalFrames <= 0) {
        throw new Error(`Server stem block ${clip.sectionId} has an invalid total frame count.`);
      }
      const channels = Math.min(2, source.channels);
      let combined = this.preparedBuffers.get(key) ?? null;
      if (!combined || combined.length !== totalFrames || combined.sampleRate !== context.sampleRate) {
        combined = context.createBuffer(channels, totalFrames, context.sampleRate);
        this.preparedBuffers.set(key, combined);
        this.remoteBufferKeys.add(key);
        this.sourceCoverage.set(key, []);
        this.bufferCoverage.set(key, []);
      }
      const assemblyStartedAt = performance.now();
      let bytesFetched = 0;
      for (const { part, decoded } of decodedParts) {
        bytesFetched += decoded.length * decoded.numberOfChannels * 2;
        const startFrame = mapSourceSampleRate(
          part.startSample - sourceOriginSample, source.sampleRate, context.sampleRate,
        );
        const endFrame = mapSourceSampleRate(
          part.endSample - sourceOriginSample, source.sampleRate, context.sampleRate,
        );
        if (startFrame === null || endFrame === null || endFrame <= startFrame) {
          throw new Error(`Server stem block ${clip.sectionId} has invalid mapped frame boundaries.`);
        }
        if (this.coversSourceRange(key, part.startSample, part.endSample)) continue;
        const targetFrames = endFrame - startFrame;
        for (let channel = 0; channel < channels; channel++) {
          const input = decoded.getChannelData(Math.min(channel, decoded.numberOfChannels - 1));
          const output = combined.getChannelData(channel);
          if (input.length === targetFrames) {
            output.set(input, startFrame);
            continue;
          }
          // Normalize decoder rounding to the exact frame span declared by
          // the source manifest. Linear interpolation only affects this
          // boundary correction; playback remains at 1x on the shared clock.
          const scale = input.length / targetFrames;
          for (let frame = 0; frame < targetFrames; frame++) {
            const sourcePosition = frame * scale;
            const left = Math.min(input.length - 1, Math.floor(sourcePosition));
            const right = Math.min(input.length - 1, left + 1);
            const fraction = sourcePosition - left;
            output[startFrame + frame] = input[left] + (input[right] - input[left]) * fraction;
          }
        }
        this.rememberCoverage(key, part.startSample, part.endSample, startFrame, endFrame);
      }
      while (this.remoteBufferKeys.size > this.maxRemoteBuffers) {
        const oldest = this.remoteBufferKeys.values().next().value as string | undefined;
        if (!oldest || oldest === key) break;
        this.remoteBufferKeys.delete(oldest);
        this.preparedBuffers.delete(oldest);
        this.sourceCoverage.delete(oldest);
        this.bufferCoverage.delete(oldest);
      }
      this.touchRemoteBuffer(key);
      if (import.meta.env.DEV) {
        this.lastBufferPreparation = {
          sectionId: clip.sectionId,
          stem: clip.stem,
          reason: options?.reason ?? (full ? "full" : "audible"),
          partial: full ? 0 : 1,
          partCount: source.parts.length,
          partsRequested: wanted.length, bytesFetched,
          queueMs: 0,
          fetchMs: 0,
          decodeMs: 0,
          assemblyMs: performance.now() - assemblyStartedAt,
          totalMs: performance.now() - preparationStartedAt,
          sampleRate: combined.sampleRate,
          frames: combined.length,
          durationSeconds: combined.duration,
        };
        console.debug("[Audio performance] remote buffer ready", this.lastBufferPreparation);
      }
      return combined;
    });
  }

  private effectiveStemGain(stem: StemName): number {
    if (this.allTracksMuted || this.mutedStems.has(stem)) return 0;
    if (this.soloedStems.size > 0 && !this.soloedStems.has(stem)) return 0;
    return 1;
  }

  private refreshStemGains() {
    const context = getAudioContext();
    for (const { stem, node } of this.sourceMixNodes.values()) {
      node.gain.setTargetAtTime(this.effectiveStemGain(stem), context.currentTime, 0.003);
    }
    for (const group of this.groupPlaybacks) {
      group.mix.gain.setTargetAtTime(this.effectiveStemGain(group.stem), context.currentTime, 0.003);
    }
  }

  setAllTracksMuted(muted: boolean) {
    this.allTracksMuted = muted;
    this.refreshStemGains();
  }

  areAllTracksMuted() { return this.allTracksMuted; }

  setGlobalArrangementLoop(enabled: boolean) { this.globalArrangementLoop = enabled; }
  isGlobalArrangementLoopEnabled() { return this.globalArrangementLoop; }

  setTrackMuted(stem: StemName, muted: boolean) {
    if (muted) this.mutedStems.add(stem);
    else this.mutedStems.delete(stem);
    this.refreshStemGains();
  }

  setTrackSolo(stem: StemName, solo: boolean) {
    if (solo) this.soloedStems.add(stem);
    else this.soloedStems.delete(stem);
    this.refreshStemGains();
  }

  setClipLoop(clipId: string, enabled: boolean) {
    const pad = this.padPlaybacks.get(clipId);
    if (pad) {
      this.setPadLoop(pad, enabled);
      return;
    }
    const source = this.sources.get(clipId);
    const storedClip = getClipState().clips[clipId];
    // The clip store is updated by the UI before this method is called, so
    // its loopEnabled value already equals `enabled` here.
    if (!source || !storedClip?.active || this.globallyPaused) return;
    const clip = { ...storedClip, loopEnabled: enabled };

    const sourceOffset = this.getCurrentSourceOffset(clipId);
    const wasLocalPlayback = this.localPlaybackClipIds.has(clipId) &&
      !this.hasSharedGroupPeer(clipId);
    const context = getAudioContext();
    const scheduledTime = context.currentTime + 0.03;
    const timelinePositionAtStart = this.getPositionAtContextTime(scheduledTime);
    const generation = this.generation;
    this.stopSource(clipId);
    if (wasLocalPlayback) this.localPlaybackClipIds.add(clipId);
    else this.localPlaybackClipIds.delete(clipId);
    void this.scheduleClip(
      clip,
      timelinePositionAtStart,
      scheduledTime,
      generation,
      wasLocalPlayback ? "clip-local" : "timeline",
      wasLocalPlayback
        ? sourceOffset + (scheduledTime - context.currentTime)
        : undefined,
    ).then(() => {
      if (!this.sources.has(clipId) && generation === this.generation) {
        this.activeClipIds.delete(clipId);
        this.localPlaybackClipIds.delete(clipId);
        this.pausedLocalOffsets.delete(clipId);
        this.syncTransport();
      }
    });
  }

  private async extendRemoteClip(
    clip: AudioClip,
    anchor: {
      when: number;
      offset: number;
      sourceEnd: number;
      sourceStart: number;
      generation: number;
      clipGeneration: number;
    },
  ) {
    this.clipExtensions.add(clip.id);
    this.recordPlaybackDebug(clip.id, "extending", "remote-continuation-started", {
      stem: clip.stem, offset: anchor.offset, sourceEnd: anchor.sourceEnd,
    });
    const key = `${clip.sectionId}:${clip.stem}`;
    try {
      let when = anchor.when;
      let offset = anchor.offset;
      let stalls = 0;
      while (offset < anchor.sourceEnd) {
        if (anchor.generation !== this.generation ||
          !this.isCurrentClipGeneration(clip.id, anchor.clipGeneration) ||
          !getClipState().clips[clip.id]?.active) {
          this.recordPlaybackDebug(clip.id, "cancelled", "continuation-invalidated", {
            anchorGeneration: anchor.generation, currentGeneration: this.generation,
            clipGeneration: anchor.clipGeneration,
          });
          return;
        }
        const buffer = this.preparedBuffers.get(key);
        const rate = buffer?.sampleRate ?? this.getTimelineSampleRate();
        const timelinePosition = clip.startTime + Math.max(0, offset - anchor.sourceStart);
        if (!this.audibleRangeReady(clip, timelinePosition)) {
          await this.getClipBufferAsync(clip, {
            full: false, priority: 1, timelinePosition, reason: "prefetch",
          });
        }
        if (anchor.generation !== this.generation ||
          !this.isCurrentClipGeneration(clip.id, anchor.clipGeneration)) {
          this.recordPlaybackDebug(clip.id, "cancelled", "continuation-generation-changed", {
            anchorGeneration: anchor.generation, currentGeneration: this.generation,
          });
          return;
        }
        const ready = this.preparedBuffers.get(key);
        if (!ready) {
          this.recordPlaybackDebug(clip.id, "stalled", "continuation-buffer-missing", { offset, timelinePosition });
          return;
        }
        const fromFrame = Math.round(offset * ready.sampleRate);
        const endFrame = this.contiguousCoverageEnd(key, fromFrame, ready.length);
        const endSeconds = Math.min(anchor.sourceEnd, endFrame / ready.sampleRate);
        if (endSeconds <= offset + (1 / ready.sampleRate)) {
          if (++stalls > 2) {
            this.recordPlaybackDebug(clip.id, "stalled", "continuation-retry-limit-exceeded", {
              offset, sourceEnd: anchor.sourceEnd, stalls, sampleRate: ready.sampleRate,
              contiguousEndFrame: endFrame,
            });
            return;
          }
          const nextTimeline = clip.startTime + Math.max(0, offset - anchor.sourceStart) + (1 / ready.sampleRate);
          if (nextTimeline >= clip.endTime) {
            this.recordPlaybackDebug(clip.id, "stalled", "continuation-next-request-past-clip-end", {
              nextTimeline, clipEndTime: clip.endTime, offset, sourceEnd: anchor.sourceEnd,
            });
            return;
          }
          await this.getClipBufferAsync(clip, {
            full: false, priority: 1, timelinePosition: nextTimeline, reason: "prefetch",
          });
          continue;
        }
        stalls = 0;
        let sliceOffset = offset;
        let sliceWhen = when;
        const context = getAudioContext();
        if (sliceWhen < context.currentTime + 0.02) {
          const late = context.currentTime + 0.03 - sliceWhen;
          sliceWhen = context.currentTime + 0.03;
          sliceOffset += late;
        }
        if (sliceOffset >= anchor.sourceEnd) {
          this.recordPlaybackDebug(clip.id, "ended", "continuation-source-end-reached", { sliceOffset, sourceEnd: anchor.sourceEnd });
          return;
        }
        const duration = Math.min(endSeconds, anchor.sourceEnd) - sliceOffset;
        if (duration <= 0) {
          this.recordPlaybackDebug(clip.id, "stalled", "continuation-nonpositive-duration", {
            duration, sliceOffset, endSeconds, sourceEnd: anchor.sourceEnd,
          });
          return;
        }
        this.spawnTrailingSlice(clip, ready, sliceWhen, sliceOffset, duration, anchor);
        offset = sliceOffset + duration;
        when = sliceWhen + duration;
        if (offset >= anchor.sourceEnd - (1 / rate)) break;
      }
    } catch (error) {
      this.recordPlaybackDebug(clip.id, "failed", "continuation-load-or-schedule-failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      console.error("[Audio playback] Could not extend server segment:", error);
    } finally {
      this.clipExtensions.delete(clip.id);
      if (this.playbackDebugStates.get(clip.id)?.state === "extending") {
        this.recordPlaybackDebug(clip.id, "playing", "continuation-finished-or-yielded", {
          remainingTrailingSources: this.trailingSources.get(clip.id)?.size ?? 0,
        });
      }
      if (!this.sources.has(clip.id) && !(this.trailingSources.get(clip.id)?.size)) {
        this.activeClipIds.delete(clip.id);
        this.localPlaybackClipIds.delete(clip.id);
        this.pausedLocalOffsets.delete(clip.id);
        this.syncTransport();
      }
    }
  }

  private spawnTrailingSlice(
    clip: AudioClip,
    buffer: AudioBuffer,
    when: number,
    offset: number,
    duration: number,
    anchor: { generation: number; clipGeneration: number },
  ) {
    if (anchor.generation !== this.generation || !this.isCurrentClipGeneration(clip.id, anchor.clipGeneration)) {
      this.recordPlaybackDebug(clip.id, "cancelled", "trailing-slice-generation-mismatch", {
        anchorGeneration: anchor.generation, currentGeneration: this.generation,
        anchorClipGeneration: anchor.clipGeneration,
      });
      return;
    }
    const context = getAudioContext();
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = 1;
    const mixNode = context.createGain();
    mixNode.gain.value = this.effectiveStemGain(clip.stem);
    source.connect(mixNode);
    mixNode.connect(context.destination);
    source.start(when, offset, duration);
    this.recordPlaybackDebug(clip.id, "playing", "trailing-slice-scheduled", {
      stem: clip.stem, when, offset, duration, sampleRate: buffer.sampleRate,
    });
    const bucket = this.trailingSources.get(clip.id) ?? new Set<AudioBufferSourceNode>();
    bucket.add(source);
    this.trailingSources.set(clip.id, bucket);
    this.trailingMix.set(source, {
      stem: clip.stem,
      node: mixNode,
      diagnosticAnalyser: null,
      diagnosticSilence: null,
    });
    source.onended = () => {
      source.disconnect();
      mixNode.disconnect();
      this.trailingSources.get(clip.id)?.delete(source);
      this.recordPlaybackDebug(clip.id, "ended", "trailing-source-ended", {
        remainingTrailingSources: this.trailingSources.get(clip.id)?.size ?? 0,
      });
      this.trailingMix.delete(source);
      if (anchor.generation !== this.generation || !this.isCurrentClipGeneration(clip.id, anchor.clipGeneration)) return;
      if (this.sources.get(clip.id) === source) {
        const next = this.trailingSources.get(clip.id)?.values().next().value as AudioBufferSourceNode | undefined;
        if (next) {
          this.trailingSources.get(clip.id)!.delete(next);
          this.sources.set(clip.id, next);
          const mix = this.trailingMix.get(next);
          if (mix) {
            this.sourceMixNodes.set(clip.id, mix);
            this.trailingMix.delete(next);
          }
          this.syncTransport();
          return;
        }
        this.sources.delete(clip.id);
        this.sourceMixNodes.delete(clip.id);
        this.sourceSchedules.delete(clip.id);
        if (this.clipExtensions.has(clip.id)) {
          this.syncTransport();
          return;
        }
        this.activeClipIds.delete(clip.id);
        this.localPlaybackClipIds.delete(clip.id);
        this.pausedLocalOffsets.delete(clip.id);
        this.syncTransport();
      }
    };
    if (import.meta.env.DEV) {
      console.debug("[Audio performance] continuation scheduled", {
        clipId: clip.id,
        stem: clip.stem,
        when,
        offset,
        duration,
      });
    }
  }

  private scheduleClip(
    clip: AudioClip,
    timelinePosition: number,
    startAt: number,
    generation: number,
    scheduleMode: "timeline" | "clip-local" = "timeline",
    clipLocalOffset?: number,
    startMeasurement?: { requestStartedAtMs: number; resumeDurationMs: number },
  ): Promise<void> {
    if (this.sources.has(clip.id)) return Promise.resolve();
    // A new request supersedes any older in-flight load/decode for this clip.
    // The older request may still settle, but it cannot create or own a source.
    const clipGeneration = this.advanceClipGeneration(clip.id);
    this.schedulingClipIds.add(clip.id);
    return this.scheduleClipNow(
      clip, timelinePosition, startAt, generation, clipGeneration,
      scheduleMode, clipLocalOffset, startMeasurement,
    ).then(() => {
      // A failed fetch/decode or an invalid source range must not leave a
      // phantom "playing" clip in the transport. scheduleClipNow can return
      // without creating a source, so reconcile the transport after it settles.
      if (
        generation === this.generation &&
        this.isCurrentClipGeneration(clip.id, clipGeneration) &&
        this.activeClipIds.has(clip.id) &&
        !this.sources.has(clip.id)
      ) {
        if (import.meta.env.DEV) {
          console.error("[Audio playback] Clip scheduling finished without an audio source", {
            clipId: clip.id,
            stem: clip.stem,
            sectionId: clip.sectionId,
            startTime: clip.startTime,
            endTime: clip.endTime,
            timelinePosition,
            scheduleMode,
          });
        }
        this.activeClipIds.delete(clip.id);
        this.localPlaybackClipIds.delete(clip.id);
        this.pausedLocalOffsets.delete(clip.id);
        this.syncTransport();
      }
    }).finally(() => {
      if (this.isCurrentClipGeneration(clip.id, clipGeneration)) {
        this.schedulingClipIds.delete(clip.id);
      }
    });
  }

  private async scheduleClipNow(
    clip: AudioClip,
    timelinePosition: number,
    startAt: number,
    generation: number,
    clipGeneration: number,
    scheduleMode: "timeline" | "clip-local" = "timeline",
    clipLocalOffset?: number,
    startMeasurement?: { requestStartedAtMs: number; resumeDurationMs: number },
  ) {
    if (this.sources.has(clip.id) || !this.isCurrentClipGeneration(clip.id, clipGeneration)) return;
    this.recordPlaybackDebug(clip.id, "loading", "clip-scheduling-started", {
      stem: clip.stem, sectionId: clip.sectionId, timelinePosition, scheduleMode,
      clipStartTime: clip.startTime, clipEndTime: clip.endTime,
    });
    const requestContextTime = getAudioContext().currentTime;

    const clipDuration = clip.endTime - clip.startTime;

    if (clipDuration <= 0) return;

    const stemKey = `${clip.sectionId}:${clip.stem}`;
    let buffer = this.getClipBuffer(clip);
    if (!buffer && this.audibleRangeReady(clip, timelinePosition)) {
      buffer = this.preparedBuffers.get(stemKey) ?? null;
    }
    if (!buffer) {
      try {
        buffer = await this.getClipBufferAsync(clip, clip.loopEnabled
          ? { full: true, priority: 0, timelinePosition, reason: "schedule" }
          : { full: false, priority: 0, timelinePosition, reason: "schedule" });
      } catch (error) {
        this.recordPlaybackDebug(clip.id, "failed", "initial-segment-load-failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        console.error("[Audio playback] Could not load server segment:", error);
        return;
      }
      if (!buffer || generation !== this.generation ||
        !this.isCurrentClipGeneration(clip.id, clipGeneration) ||
        this.sources.has(clip.id) || !getClipState().clips[clip.id]?.active) return;
      const context = getAudioContext();
      if (scheduleMode === "timeline" &&
        generation === this.generation && !this.globallyPaused) {
        // Rebase late network/decode completion onto the ONE shared clock in
        // both arrangement playback and clip audition. A stale AudioContext
        // startAt paired with an advanced timelinePosition can make a newly
        // joined stem start at the wrong source offset (or be skipped).
        startAt = context.currentTime + 0.03;
        timelinePosition = this.getPositionAtContextTime(startAt);
      } else {
        const elapsed = Math.max(0, context.currentTime - requestContextTime);
        timelinePosition += elapsed;
        if (scheduleMode === "clip-local" && clipLocalOffset !== undefined) {
          clipLocalOffset += elapsed;
        }
      }
    }

    // Remote WAV decoding resamples to the shared AudioContext rate. Clip
    // metadata remains in the source stem's frame clock, so convert both
    // endpoints before using AudioBuffer-local sample offsets.
    const sourceRate = getProjectState().completedSections[clip.sectionId]?.sampleRate ?? buffer.sampleRate;
    const mappedStart = mapSourceSampleRate(clip.sourceStartSample, sourceRate, buffer.sampleRate);
    const mappedEnd = mapSourceSampleRate(clip.sourceEndSample, sourceRate, buffer.sampleRate);
    if (mappedStart === null || mappedEnd === null) return;
    const sourceStartSample = mappedStart;
    const sourceEndSample = Math.min(buffer.length, mappedEnd);
    if (sourceEndSample <= sourceStartSample) return;

    const sourceStart = sourceStartSample / buffer.sampleRate;
    const sourceEnd = sourceEndSample / buffer.sampleRate;
    const sourceDuration = sourceEnd - sourceStart;

    // Audio timeline time and AudioBuffer time are both seconds. Their sample
    // rates may differ, but playback remains at 1x; convert timeline deltas to
    // source frames using the buffer's own sample clock.
    const sourceMatchesTimeline = sourceRangeMatchesTimeline(
      sourceStartSample,
      sourceEndSample,
      clip.startTime,
      clip.endTime,
      buffer.sampleRate,
    );

    // Reconcile this source against the master clock at the exact AudioContext
    // start anchor. The caller normally passes this same snapshot, but a section
    // can finish loading between the request and this point. Never let a stale
    // caller snapshot become a second timeline origin.
    if (scheduleMode === "timeline" && generation === this.generation &&
      this.groupClock?.playing && !this.globallyPaused) {
      timelinePosition = this.getPositionAtContextTime(startAt);
    }

    // Keep future clips at their actual arrangement positions. Their delay is
    // derived from the reconciled master-clock position, not fetch completion.
    const scheduleDelay = scheduleMode === "clip-local"
      ? 0
      : Math.max(0, clip.startTime - timelinePosition);

    // Resolve loop phase in integer AudioBuffer frames BEFORE mapping.
    // The mapper rejects offsets beyond bufferLength, so wrapping after the
    // mapping (as the old code did) can never work for a playhead past clip end.
    let mappingTimelinePosition = timelinePosition;
    if (scheduleMode === "timeline" && clip.loopEnabled &&
      timelinePosition >= clip.endTime) {
      const sourceRangeFrames = sourceEndSample - sourceStartSample;
      const elapsedFrames = Math.round(
        (timelinePosition - clip.startTime) * buffer.sampleRate,
      );
      if (sourceRangeFrames <= 0 || !Number.isSafeInteger(elapsedFrames)) return;
      const loopPhaseFrames = elapsedFrames % sourceRangeFrames;
      mappingTimelinePosition = clip.startTime + loopPhaseFrames / buffer.sampleRate;
    }

    const mappedSource = scheduleMode === "clip-local"
      ? null
      : mapTimelineToClipSource({
        timelinePosition: mappingTimelinePosition,
        clipStartTime: clip.startTime,
        sourceStartSample,
        bufferSampleRate: buffer.sampleRate,
        bufferLength: buffer.length,
      });
    if (scheduleMode === "timeline" && !mappedSource) return;

    let sourceOffset = scheduleMode === "clip-local"
      ? clipLocalOffset ?? sourceStart
      : mappedSource!.sourceOffsetSeconds;

    if (!Number.isFinite(sourceOffset) || sourceOffset < sourceStart || sourceOffset > buffer.duration) return;

    // If the playhead has passed this clip, only a looping clip
    // can continue from its wrapped position.
    if (sourceOffset >= sourceEnd) {
      if (!clip.loopEnabled) return;

      sourceOffset = sourceStart +
        ((sourceOffset - sourceStart) % sourceDuration);
    }

    // There may have been an asynchronous buffer load above. Recheck both
    // generations immediately before constructing a one-shot source node.
    if (generation !== this.generation ||
      !this.isCurrentClipGeneration(clip.id, clipGeneration) || this.sources.has(clip.id)) return;

    const source = getAudioContext().createBufferSource();

    source.buffer = buffer;
    source.playbackRate.value = 1;
    source.loop = clip.loopEnabled;

    if (clip.loopEnabled) {
      source.loopStart = sourceStart;
      source.loopEnd = sourceEnd;
    }

    const context = getAudioContext();
    const mixNode = context.createGain();
    mixNode.gain.value = this.effectiveStemGain(clip.stem);
    source.connect(mixNode);
    mixNode.connect(context.destination);
    let diagnosticAnalyser: AnalyserNode | null = null;
    let diagnosticSilence: GainNode | null = null;
    if (import.meta.env.DEV) {
      // Development-only tap for Firefox E2E signal-phase measurements. The
      // zero-gain branch reaches the destination so the analyser observes
      // rendered PCM without changing the audible gain path.
      diagnosticAnalyser = context.createAnalyser();
      diagnosticAnalyser.fftSize = 4096;
      diagnosticAnalyser.smoothingTimeConstant = 0;
      diagnosticSilence = context.createGain();
      diagnosticSilence.gain.value = 0;
      mixNode.connect(diagnosticAnalyser);
      diagnosticAnalyser.connect(diagnosticSilence);
      diagnosticSilence.connect(context.destination);
    }

    const scheduledTime = startAt + scheduleDelay;
    const timelinePositionAtStart = scheduleMode === "clip-local"
      ? this.getPositionAtContextTime(scheduledTime)
      : timelinePosition + scheduleDelay;

    if (import.meta.env.DEV) {
      const sourceStartArguments = clip.loopEnabled
        ? [scheduledTime, sourceOffset]
        : [scheduledTime, sourceOffset, sourceEnd - sourceOffset];
      const context = getAudioContext();
      const section = getProjectState().completedSections[clip.sectionId];
      const expectedTimelineAtStart = timelinePosition + scheduleDelay;
      const expectedContentTime = scheduleMode === "clip-local"
        ? clip.startTime + (sourceOffset - sourceStart)
        : clip.loopEnabled
          ? clip.startTime +
          ((expectedTimelineAtStart - clip.startTime) % clipDuration + clipDuration) % clipDuration
          : expectedTimelineAtStart;
      const sourceOffsetSamples = Math.round(sourceOffset * buffer.sampleRate);
      const sourceTimelineAtStart = clip.startTime +
        (sourceOffset - sourceStart);
      const expectedBufferSample = sourceStartSample +
        Math.max(0, expectedContentTime - clip.startTime) * buffer.sampleRate;
      const sourceMappingErrorSamples = sourceOffsetSamples - expectedBufferSample;
      console.debug("[Audio timing] source scheduled", {
        clipId: clip.id,
        stem: clip.stem,
        clipStartTime: clip.startTime,
        clipEndTime: clip.endTime,
        sectionStartTime: section?.startTime,
        sectionStartSample: section?.startSample,
        sourceStartSample,
        sourceEndSample,
        sourceOriginSample: section?.startSample,
        bufferOriginSample: 0,
        sourceRangeMatchesTimeline: sourceMatchesTimeline,
        sourceRangeDurationDifferenceMs: (sourceDuration - clipDuration) * 1000,
        loopEnabled: clip.loopEnabled,
        scheduleMode,
        globalTimelinePosition: timelinePosition,
        audioContextCurrentTime: context.currentTime,
        scheduledSourceStartTime: scheduledTime,
        sourceStartArguments,
        requestedTimelineAtStart: expectedTimelineAtStart,
        expectedClipContentTime: expectedContentTime,
        mappedSourceTimelineAtStart: sourceTimelineAtStart,
        timelineDifferenceMs: (sourceTimelineAtStart - expectedContentTime) * 1000,
        sourceMappingErrorSamples,
        sourceOffsetSeconds: sourceOffset,
        sourceOffsetSamples,
        playbackRate: 1,
        sampleRate: buffer.sampleRate,
        bufferDuration: buffer.duration,
        activeSourceCountBeforeStart: this.sources.size,
      });
    }

    const sourceStartCallAt = import.meta.env.DEV ? performance.now() : 0;
    const sourceStartCallContextTime = import.meta.env.DEV
      ? getAudioContext().currentTime
      : 0;
    const offsetFrame = Math.min(buffer.length, Math.max(0, Math.round(sourceOffset * buffer.sampleRate)));
    const coveredEndFrame = this.contiguousCoverageEnd(stemKey, offsetFrame, buffer.length);
    const playableEnd = Math.min(sourceEnd, coveredEndFrame / buffer.sampleRate);
    const playableRemaining = playableEnd - sourceOffset;
    if (clip.loopEnabled) {
      source.start(scheduledTime, sourceOffset);
    } else {
      if (playableRemaining <= 0) {
        this.recordPlaybackDebug(clip.id, "stalled", "no-contiguous-audio-coverage", {
          stem: clip.stem, sourceOffset, offsetFrame, coveredEndFrame,
          playableEnd, bufferFrames: buffer.length, sampleRate: buffer.sampleRate,
        });
        source.disconnect();
        return;
      }
      source.start(scheduledTime, sourceOffset, playableRemaining);
    }

    this.recordPlaybackDebug(clip.id, "playing", "audio-source-started", {
      stem: clip.stem, sectionId: clip.sectionId, timelinePosition,
      sourceOffset, playableEnd, sourceEnd, playableRemaining,
      partialCoverage: playableEnd < sourceEnd - (1 / buffer.sampleRate),
      sampleRate: buffer.sampleRate, bufferDuration: buffer.duration,
    });
    if (import.meta.env.DEV) {
      const context = getAudioContext();
      const section = getProjectState().completedSections[clip.sectionId];
      const estimatedOutputDelayMs = Math.max(0, scheduledTime - context.currentTime) * 1000 +
        (context.baseLatency + (context.outputLatency ?? 0)) * 1000;
      this.lastPlaybackStart = {
        clipId: clip.id,
        requestToSourceStartMs: startMeasurement
          ? sourceStartCallAt - startMeasurement.requestStartedAtMs
          : 0,
        audioContextResumeMs: startMeasurement?.resumeDurationMs ?? 0,
        scheduledLeadMs: Math.max(0, scheduledTime - context.currentTime) * 1000,
        estimatedOutputDelayMs,
        estimatedClickToAudibleMs: startMeasurement
          ? sourceStartCallAt - startMeasurement.requestStartedAtMs + estimatedOutputDelayMs
          : estimatedOutputDelayMs,
        sampleRate: buffer.sampleRate,
      };
      console.debug("[Audio performance] source.start issued", {
        ...this.lastPlaybackStart,
        measuredAt: "AudioBufferSourceNode.start call; output delay is estimated from browser latency reports",
      });
      // `when` is the Web Audio scheduled start on the context clock. This
      // post-call event proves start() returned for this source; it does not
      // claim that physical speaker output was measured.
      console.debug("[Audio timing] source.start called", {
        clipId: clip.id,
        stem: clip.stem,
        sectionId: clip.sectionId,
        clipTimelineStart: clip.startTime,
        clipTimelineEnd: clip.endTime,
        sectionTimelineStart: section?.startTime,
        sectionSourceStartSample: section?.startSample,
        clipSourceStartSample: clip.sourceStartSample,
        clipSourceEndSample: clip.sourceEndSample,
        globalTimelinePosition: timelinePosition,
        expectedTimelineAtScheduledStart: timelinePosition + scheduleDelay,
        scheduleMode,
        playbackGeneration: generation,
        audioContextTimeAtStartCall: sourceStartCallContextTime,
        scheduledAudioContextTime: scheduledTime,
        scheduledLeadMs: (scheduledTime - sourceStartCallContextTime) * 1000,
        scheduleDelaySeconds: scheduleDelay,
        sourceOffsetSeconds: sourceOffset,
        sourceOffsetSamples: Math.round(sourceOffset * buffer.sampleRate),
        bufferSampleRate: buffer.sampleRate,
        bufferFrames: buffer.length,
        bufferChannels: buffer.numberOfChannels,
        bufferDurationSeconds: buffer.duration,
        startArguments: clip.loopEnabled
          ? [scheduledTime, sourceOffset]
          : [scheduledTime, sourceOffset, sourceEnd - sourceOffset],
        activeSourceCountAfterStart: this.sources.size + 1,
      });
    }

    this.sources.set(clip.id, source);
    this.sourceMixNodes.set(clip.id, {
      stem: clip.stem,
      node: mixNode,
      diagnosticAnalyser,
      diagnosticSilence,
    });
    this.sourceSchedules.set(clip.id, {
      scheduledTime,
      sourceOffset,
      playbackRate: 1,
      sourceStart,
      sourceEnd,
      loop: clip.loopEnabled,
      timelinePositionAtStart,
      groupId: this.getGroupId(),
      generation,
      clipGeneration,
    });
    if (!clip.loopEnabled && playableEnd < sourceEnd - (1 / buffer.sampleRate)) {
      void this.extendRemoteClip(clip, {
        when: scheduledTime + playableRemaining,
        offset: playableEnd,
        sourceEnd,
        sourceStart,
        generation,
        clipGeneration,
      });
    }
    if (import.meta.env.DEV) {
      const clock = this.groupClock;
      const transportSampleRate = clock?.sampleRate ?? this.getTimelineSampleRate();
      const anchorTimelinePosition = clock
        ? clock.sourcePositionFrames / clock.sampleRate
        : null;
      const activeStemSchedules = [...this.sourceSchedules].map(([activeClipId, schedule]) => {
        const activeClip = getClipState().clips[activeClipId];
        const activeBuffer = activeClip ? this.getClipBuffer(activeClip) : null;
        const expectedContextTimeFromTransport = clock && anchorTimelinePosition !== null
          ? clock.scheduledContextTime + schedule.timelinePositionAtStart - anchorTimelinePosition
          : null;
        const primaryDurationSeconds = schedule.loop
          ? null
          : Math.max(0, schedule.sourceEnd - schedule.sourceOffset) / schedule.playbackRate;
        return {
          clipId: activeClipId,
          stem: activeClip?.stem,
          sectionId: activeClip?.sectionId,
          sampleRate: activeBuffer?.sampleRate ?? null,
          bufferFrames: activeBuffer?.length ?? null,
          scheduledContextTime: schedule.scheduledTime,
          expectedContextTimeFromTransport,
          transportMappingErrorMs: expectedContextTimeFromTransport === null
            ? null
            : (schedule.scheduledTime - expectedContextTimeFromTransport) * 1000,
          sourceOffsetSeconds: schedule.sourceOffset,
          sourceEndSeconds: schedule.sourceEnd,
          timelinePositionAtStart: schedule.timelinePositionAtStart,
          playbackRate: schedule.playbackRate,
          looping: schedule.loop,
          estimatedPrimaryEndContextTime: primaryDurationSeconds === null
            ? null
            : schedule.scheduledTime + primaryDurationSeconds,
          generation: schedule.generation,
        };
      });
      const sameTimelineStartGroups = new Map<number, typeof activeStemSchedules>();
      for (const item of activeStemSchedules) {
        const key = Math.round(item.timelinePositionAtStart * 1000);
        const group = sameTimelineStartGroups.get(key) ?? [];
        group.push(item);
        sameTimelineStartGroups.set(key, group);
      }
      const synchronizedGroups = [...sameTimelineStartGroups.entries()]
        .filter(([, items]) => items.length > 1)
        .map(([timelineStartMs, items]) => ({
          timelineStart: timelineStartMs / 1000,
          stems: items.map((item) => item.stem),
          scheduledContextTimeSpreadMs: (
            Math.max(...items.map((item) => item.scheduledContextTime)) -
            Math.min(...items.map((item) => item.scheduledContextTime))
          ) * 1000,
        }));
      const mappingErrors = activeStemSchedules
        .map((item) => item.transportMappingErrorMs)
        .filter((value): value is number => value !== null);
      console.debug("[DubPad timing] Concurrent stem playback cohort", {
        audioContextSampleRate: getAudioContext().sampleRate,
        transportSampleRate,
        audioContextCurrentTime: getAudioContext().currentTime,
        transportAnchor: clock ? {
          timelinePosition: anchorTimelinePosition,
          scheduledContextTime: clock.scheduledContextTime,
          playing: clock.playing,
          generation: clock.playbackGeneration,
        } : null,
        trackedSourceScheduleCount: activeStemSchedules.length,
        activeStemSchedules,
        sameTimelineStartGroups: synchronizedGroups,
        transportMappingErrorRangeMs: mappingErrors.length
          ? {
            min: Math.min(...mappingErrors),
            max: Math.max(...mappingErrors),
          }
          : null,
      });
    }
    this.syncTransport();

    source.onended = () => {
      source.disconnect();
      mixNode.disconnect();
      diagnosticAnalyser?.disconnect();
      diagnosticSilence?.disconnect();
      this.recordPlaybackDebug(clip.id, "ended", "primary-source-ended", {
        stem: clip.stem,
        generationAtSchedule: generation,
        currentGeneration: this.generation,
        remainingTrailingSources: this.trailingSources.get(clip.id)?.size ?? 0,
        continuationActive: this.clipExtensions.has(clip.id),
      });

      // Ignore callbacks from an earlier playback generation.
      if (generation !== this.generation ||
        !this.isCurrentClipGeneration(clip.id, clipGeneration)) return;

      if (this.sources.get(clip.id) === source) {
        const trailing = this.trailingSources.get(clip.id);
        const next = trailing?.values().next().value as AudioBufferSourceNode | undefined;
        if (next) {
          trailing!.delete(next);
          this.sources.set(clip.id, next);
          const mix = this.trailingMix.get(next);
          if (mix) {
            this.sourceMixNodes.set(clip.id, mix);
            this.trailingMix.delete(next);
          }
          this.syncTransport();
          return;
        }
        this.sources.delete(clip.id);
        this.sourceMixNodes.delete(clip.id);
        this.sourceSchedules.delete(clip.id);
        if (this.clipExtensions.has(clip.id)) {
          this.syncTransport();
          return;
        }
        this.localPlaybackClipIds.delete(clip.id);
        this.pausedLocalOffsets.delete(clip.id);
        this.activeClipIds.delete(clip.id);
        this.syncTransport();
      }
    };
  }

  private syncTransport() {
    // Clip indicators represent real AudioBufferSourceNodes, not merely clips
    // armed for arrangement playback or waiting on a remote segment download.
    const playingClipIds = [...this.sources.keys()];

    // The active clip set is UI/control state; a source can remain audible
    // while that set is being reconciled after an individual clip is stopped.
    // Keep the shared audition clock identified by the actual live sources.
    const synchronizedStemStillActive = this.synchronizedAuditionStem !== null &&
      [...this.sourceMixNodes.values()].some((source) =>
        source.stem === this.synchronizedAuditionStem
      );
    if (!synchronizedStemStillActive) {
      this.synchronizedAuditionStem = null;
      this.synchronizedAuditionClipIds.clear();
    }

    updateTransport({
      // Transport continues while missing sections load. Late clips join at
      // the live master-clock position; network latency never pauses the song.
      isPlaying: this.mode !== null && !this.globallyPaused,
      isBuffering: false,
      isPaused: this.mode !== null && this.globallyPaused,
      playingClipIds,
      activeClipId: playingClipIds[0] ?? null,
      currentTime: this.getAudiblePosition(),
      mode: this.mode,
      duration: this.duration,
      synchronizedAuditionStem: this.synchronizedAuditionStem,
      synchronizedAuditionClipIds: [...this.synchronizedAuditionClipIds],
      clipLocalPlaybackStartPositions: Object.fromEntries(
        [...this.sourceSchedules]
          .filter(([clipId]) => this.localPlaybackClipIds.has(clipId))
          .map(([clipId, schedule]) => [clipId, schedule.timelinePositionAtStart]),
      ),
      groupClipIds: this.groupClipIdsByStem(),
    });

    if (this.activeClipIds.size === 0 && this.groupPlaybacks.size === 0) {
      this.synchronizedAuditionStem = null;
      this.cancelClock();
      this.mode = null;
      this.globallyPaused = false;

      updateTransport({
        isPlaying: false,
        isBuffering: false,
        isPaused: false,
        mode: null,
        activeClipId: null,
        playingClipIds: [],
        synchronizedAuditionStem: null,
        synchronizedAuditionClipIds: [],
        groupClipIds: {},
      });
    }
  }

  private cancelClock() {
    cancelAnimationFrame(this.animationFrame);
    if (this.sectionSchedulerTimer !== null) {
      clearTimeout(this.sectionSchedulerTimer);
      this.sectionSchedulerTimer = null;
    }
  }

  private startClock() {
    this.cancelClock();
    if (import.meta.env.DEV) {
      this.frameMetrics.lastFrameAt = 0;
      this.frameMetrics.windowStartAt = 0;
      this.frameMetrics.windowFrames = 0;
    }

    const generation = this.generation;
    this.scheduleUpcomingSections(generation);

    const tick = () => {
      if (generation !== this.generation) return;
      if (this.globallyPaused) return;

      if (import.meta.env.DEV) {
        const now = performance.now();
        if (this.frameMetrics.lastFrameAt > 0) {
          const gap = now - this.frameMetrics.lastFrameAt;
          this.frameMetrics.maxGapMs = Math.max(this.frameMetrics.maxGapMs, gap);
          if (gap > 25) this.frameMetrics.droppedFrames += Math.max(1, Math.round(gap / (1000 / 60)) - 1);
        }
        this.frameMetrics.lastFrameAt = now;
        this.frameMetrics.frames++;
        if (this.frameMetrics.windowStartAt === 0) this.frameMetrics.windowStartAt = now;
        this.frameMetrics.windowFrames++;
        const windowDuration = now - this.frameMetrics.windowStartAt;
        if (windowDuration >= 1000) {
          this.frameMetrics.fps = Math.round(this.frameMetrics.windowFrames * 1000 / windowDuration);
          this.frameMetrics.windowStartAt = now;
          this.frameMetrics.windowFrames = 0;
        }
      }
      const position = this.getPosition();
      const audiblePosition = this.getAudiblePosition();
      let hasLoopingSource = false;
      for (const schedule of this.sourceSchedules.values()) {
        if (schedule.loop) {
          hasLoopingSource = true;
          break;
        }
      }
      for (const group of this.groupPlaybacks) {
        if (group.lastIndex === Infinity) hasLoopingSource = true;
      }
      publishTransportFrame(
        hasLoopingSource ? audiblePosition : Math.min(audiblePosition, this.duration),
      );

      if (this.mode === "arrangement" && position >= this.duration && this.globalArrangementLoop && this.duration > 0) {
        this.seek(0);
        return;
      }

      if (
        this.mode === "arrangement" &&
        position >= this.duration &&
        !hasLoopingSource
      ) {
        this.recordPlaybackDebug("__transport__", "stopped", "arrangement-duration-reached", {
          position, duration: this.duration, activeClipIds: [...this.activeClipIds],
        });
        this.stop();
        return;
      }

      this.animationFrame = requestAnimationFrame(tick);
    };

    this.animationFrame = requestAnimationFrame(tick);
  }

  /**
   * Keep section loading/scheduling off the per-frame visual loop. This timer
   * only wakes a look-ahead scan; AudioContext.currentTime still determines
   * every source offset and scheduled start.
   */
  private scheduleUpcomingSections(generation: number) {
    if (generation !== this.generation || this.globallyPaused || this.mode !== "arrangement") return;
    const position = this.getPosition();
    const dueSections = new Set<string>();
    for (const clipId of this.activeClipIds) {
      const clip = getClipState().clips[clipId];
      if (!clip?.active || this.sources.has(clipId)) continue;
      if (clip.endTime <= position || clip.startTime > position + 3) continue;
      dueSections.add(clip.sectionId);
    }
    for (const sectionId of dueSections) {
      void this.scheduleSection(sectionId, generation).catch((error) =>
        console.error("[Audio playback] Synchronized section scheduling failed", { sectionId, error })
      );
    }
    this.sectionSchedulerTimer = setTimeout(
      () => this.scheduleUpcomingSections(generation),
      100,
    );
  }

  /**
   * Schedule every active stem belonging to one musical section as a group.
   * A section is never allowed to start one stem while another stem is still
   * downloading/decoding. All sources share one AudioContext start timestamp
   * and one master-timeline position.
   */
  private async scheduleSection(
    sectionId: string,
    generation: number,
    requestedStartAt?: number,
    startMeasurement?: { requestStartedAtMs: number; resumeDurationMs: number },
  ): Promise<void> {
    if (this.schedulingSectionIds.has(sectionId) || generation !== this.generation ||
      (this.sectionRetryAt.get(sectionId) ?? 0) > performance.now()) return;
    // The clip that is actually starting now defines the group. An older clip
    // that merely spans the song must not become the reference, and a later
    // clip in the same section must not be scheduled just because it shares
    // that section id.
    const activeClips = Object.values(getClipState().clips).filter((clip) =>
      clip.active && this.activeClipIds.has(clip.id)
    );
    if (!activeClips.some((clip) => clip.sectionId === sectionId)) return;

    const timelinePosition = this.getPosition();
    const group = selectSynchronizedPlaybackGroup(
      activeClips,
      timelinePosition,
      new Set(this.sources.keys()),
    );
    const includedIds = new Set(
      group.included.filter((clip) => clip.sectionId === sectionId).map((clip) => clip.id),
    );
    const clips = activeClips.filter((clip) => includedIds.has(clip.id));
    if (import.meta.env.DEV) {
      for (const decision of group.decisions.filter((decision) =>
        decision.sectionId === sectionId || decision.schedulingDecision === "reference"
      )) {
        console.debug("[Audio sync] playback group decision", decision);
      }
    }
    if (!clips.length) return;

    this.schedulingSectionIds.add(sectionId);
    try {
      const results = await Promise.all(clips.map(async (clip) => {
        try {
          const buffer = this.getClipBuffer(clip) ?? await this.getClipBufferAsync(clip);
          return { clip, buffer };
        } catch (error) {
          console.error("[Audio playback] Stem section preload failed", {
            sectionId, stem: clip.stem, clipId: clip.id, error,
          });
          return { clip, buffer: null };
        }
      }));
      if (generation !== this.generation || this.globallyPaused || this.mode === null) return;

      const ready = results.filter((item): item is { clip: AudioClip; buffer: AudioBuffer } =>
        item.buffer !== null && item.clip.active
      );
      // Never start a partial stem group: one missing decode would recreate
      // the exact audible phase drift this barrier is meant to prevent.
      if (!ready.length || ready.length !== clips.length) {
        const attempts = (this.sectionRetryCount.get(sectionId) ?? 0) + 1;
        this.sectionRetryCount.set(sectionId, attempts);
        const retryDelayMs = 500;
        this.sectionRetryAt.set(sectionId, performance.now() + retryDelayMs);
        console.error("[Audio playback] Synchronized section unavailable; retry scheduled", {
          sectionId, attempts, retryDelayMs, failedStems: results.filter((item) => !item.buffer).map(({ clip }) => clip.stem),
        });
        return;
      }

      // One snapshot for the entire section group: never let each stem use
      // its own fetch-completion time as a new timeline origin.
      const context = getAudioContext();
      const sharedStartAt = Math.max(
        requestedStartAt ?? 0,
        context.currentTime + 0.05,
      );
      let sharedTimelinePosition = this.getPositionAtContextTime(sharedStartAt);
      await Promise.all(ready.map(({ clip }) => this.scheduleClip(
        clip,
        sharedTimelinePosition,
        sharedStartAt,
        generation,
        "timeline",
        undefined,
        startMeasurement,
      )));
      if (import.meta.env.DEV) {
        for (const decision of group.decisions) {
          if (decision.schedulingDecision !== "reference" && decision.schedulingDecision !== "include") continue;
          if (decision.sectionId !== sectionId) continue;
          const delay = Math.max(0, (decision.expectedTimelinePosition ?? sharedTimelinePosition) - sharedTimelinePosition);
          console.debug("[Audio sync] playback group decision", {
            ...decision,
            masterTimelinePosition: sharedTimelinePosition,
            scheduledContextTime: sharedStartAt + delay,
            expectedTimelinePosition: decision.expectedTimelinePosition,
          });
        }
        console.debug("[Audio sync] section group scheduled", {
          sectionId,
          groupId: this.getGroupId(),
          playbackGeneration: generation,
          timelinePosition: sharedTimelinePosition,
          audioContextStartAt: sharedStartAt,
          stems: ready.map(({ clip }) => clip.stem),
          sourceCount: ready.length,
        });
      }
      this.sectionRetryAt.delete(sectionId);
      this.sectionRetryCount.delete(sectionId);
    } finally {
      this.schedulingSectionIds.delete(sectionId);
      this.syncTransport();
    }
  }

  private stopSource(clipId: string) {
    this.clipExtensions.delete(clipId);
    if (this.padPlaybacks.has(clipId)) {
      this.stopPad(clipId);
      return;
    }
    const trailing = this.trailingSources.get(clipId);
    if (trailing) {
      for (const extra of trailing) {
        extra.onended = null;
        try { extra.stop(); } catch { /* already ended */ }
        extra.disconnect();
        this.trailingMix.get(extra)?.node.disconnect();
        this.trailingMix.delete(extra);
      }
      this.trailingSources.delete(clipId);
    }
    const source = this.sources.get(clipId);

    if (!source) return;

    this.sources.delete(clipId);
    const mixNode = this.sourceMixNodes.get(clipId)?.node;
    const diagnostics = this.sourceMixNodes.get(clipId);
    this.sourceMixNodes.delete(clipId);
    this.sourceSchedules.delete(clipId);

    source.onended = null;

    try {
      source.stop();
    } catch {
      // Source may already have ended.
    }

    source.disconnect();
    mixNode?.disconnect();
    diagnostics?.diagnosticAnalyser?.disconnect();
    diagnostics?.diagnosticSilence?.disconnect();
  }

  private stopAllSources() {
    for (const clipId of [...this.sources.keys()]) {
      this.stopSource(clipId);
    }
  }

  private beginTimeline(position: number, scheduledContextTime?: number) {
    const context = getAudioContext();
    const sampleRate = this.getTimelineSampleRate();
    const sourcePositionFrames = Math.round(position * sampleRate);
    this.groupClock = {
      groupId: this.getGroupId(),
      sourcePositionFrames,
      sampleRate,
      playing: true,
      scheduledContextTime: scheduledContextTime ?? context.currentTime + 0.03,
      playbackGeneration: this.generation,
    };
    this.globallyPaused = false;
  }

  async playClip(clipId: string) {
    const requestStartedAtMs = performance.now();
    let clip = getClipState().clips[clipId];

    if (!clip?.active) return;

    // Don't restart an already playing clip.
    if (this.activeClipIds.has(clipId)) return;

    const requestTime = getAudioContext().currentTime;
    const generation = this.generation;
    const requestId = ++this.requestSequence;
    this.pendingClipRequests.set(clipId, requestId);
    let context: AudioContext;
    const resumeStartedAtMs = performance.now();
    let resumeDurationMs: number;
    try {
      context = await resumeAudioContext();
      resumeDurationMs = performance.now() - resumeStartedAtMs;
    } catch (error) {
      if (this.pendingClipRequests.get(clipId) === requestId) this.pendingClipRequests.delete(clipId);
      throw error;
    }

    // A new project, stop, seek, or newer click invalidates this asynchronous
    // request. A late AudioContext.resume() must never revive a replaced track.
    if (generation !== this.generation || this.pendingClipRequests.get(clipId) !== requestId) return;

    // AudioContext resume is asynchronous. Re-read the clip and lazily fetch
    // server-owned segment audio before deciding whether playback can start.
    clip = getClipState().clips[clipId];
    if (!clip?.active) return;

    // Pad play: a clip pressed while something plays starts at the next bar
    // line and loops on its exact share of the master bar. Whole-song
    // (arrangement) playback keeps the timeline path below.
    const grid = this.mode === "arrangement" ? null : this.getBarGrid();
    if (grid) {
      await this.playPadClip(clip, grid, generation, requestId, context, {
        requestStartedAtMs, resumeDurationMs,
      });
      return;
    }

    try {
      const audibleAt = this.mode === null ? clip.startTime : this.getPosition();
      if (!this.getClipBuffer(clip) && !this.audibleRangeReady(clip, audibleAt)) {
        await this.getClipBufferAsync(clip, {
          full: false,
          priority: 0,
          timelinePosition: audibleAt,
          reason: "playback",
        });
      }
    } catch (error) {
      if (import.meta.env.DEV) console.error("[Audio timing] segment load failed", { clipId, error });
      if (this.pendingClipRequests.get(clipId) === requestId) this.pendingClipRequests.delete(clipId);
      return;
    }
    if (generation !== this.generation || this.pendingClipRequests.get(clipId) !== requestId) return;
    this.pendingClipRequests.delete(clipId);
    clip = getClipState().clips[clipId];
    const audibleNow = this.mode === null ? clip?.startTime ?? 0 : this.getPosition();
    if (!clip?.active || (!this.getClipBuffer(clip) && !this.audibleRangeReady(clip, audibleNow))) return;

    const scheduleAt = context.currentTime + 0.03;
    // The first clip establishes the master timeline origin. Every later
    // clip must map its source offset from that same timeline position.
    // Never restart a clip at its private source beginning when joining playback.
    const resumeTimelinePosition = clip.startTime;
    if (this.mode === null) {
      this.mode = "clip";
      this.duration = this.getArrangementDuration();
      this.beginTimeline(resumeTimelinePosition, scheduleAt);
    } else if (this.duration === 0) {
      this.duration = this.getArrangementDuration();
    }

    this.activeClipIds.add(clipId);

    const position = this.getPosition();
    const targetPosition = this.getPositionAtContextTime(scheduleAt);
    const scheduleMode = "timeline" as const;
    this.localPlaybackClipIds.delete(clipId);

    // If globally paused, remember this clip and defer its source until resume.
    if (this.globallyPaused) {
      this.syncTransport();
      return;
    }

    if (import.meta.env.DEV) {
      console.debug("[Audio timing] play request", {
        clipId,
        stem: clip.stem,
        requestContextTime: requestTime,
        contextTimeAfterResume: context.currentTime,
        baseLatencySeconds: context.baseLatency,
        outputLatencySeconds: context.outputLatency ?? null,
        globalTimelinePosition: position,
        targetTimelinePosition: targetPosition,
        scheduleMode,
        clipStartTime: clip.startTime,
        clipEndTime: clip.endTime,
      });
    }

    // A new clip joins the existing global timeline.
    this.scheduleClip(
      clip,
      targetPosition,
      scheduleAt,
      this.generation,
      scheduleMode,
      undefined,
      { requestStartedAtMs, resumeDurationMs },
    );
    this.pausedLocalOffsets.delete(clipId);

    this.syncTransport();
    this.startClock();
  }

  pauseClip(clipId: string) {
    // Invalidate in-flight buffer preparation even when the clip has not yet
    // acquired a source node or entered activeClipIds.
    this.advanceClipGeneration(clipId);
    this.pendingClipRequests.delete(clipId);
    if (!this.activeClipIds.has(clipId) && !this.sources.has(clipId)) return;

    this.stopSource(clipId);
    this.activeClipIds.delete(clipId);
    // A manually stopped clip must leave the synchronized visual group too.
    // Natural source completion deliberately keeps membership until its peers end.
    this.synchronizedAuditionClipIds.delete(clipId);

    this.syncTransport();

    if (this.activeClipIds.size > 0 && !this.globallyPaused) {
      this.startClock();
    }
  }

  async toggleClip(clipId: string) {
    if (this.activeClipIds.has(clipId)) {
      this.pauseClip(clipId);
    } else {
      await this.playClip(clipId);
    }
  }

  async playArrangement(fromTime = 0) {
    const clips = Object.values(getClipState().clips)
      .filter((clip) => clip.active);

    if (!clips.length) return;

    const requestGeneration = this.generation;
    await resumeAudioContext();
    if (requestGeneration !== this.generation) return;

    this.stop();
    this.localPlaybackClipIds.clear();
    this.synchronizedAuditionStem = null;
    this.synchronizedAuditionClipIds.clear();
    this.pausedLocalOffsets.clear();

    this.mode = "arrangement";
    this.duration = this.getArrangementDuration();
    if (fromTime >= this.duration) fromTime = 0;

    // BREAKING CHANGE: start the master transport immediately. Do not wait
    // for initial stem downloads/decodes. The scheduler loads due groups in
    // the background; late clips join at the live clock position and never
    // reset or freeze the arrangement timeline.
    const playbackGeneration = this.generation;
    const initialStartAt = getAudioContext().currentTime + 0.05;
    this.beginTimeline(fromTime, initialStartAt);
    for (const clip of clips) this.activeClipIds.add(clip.id);

    this.syncTransport();
    this.startClock();

    if (import.meta.env.DEV) {
      console.debug("[Audio playback] Arrangement transport started without preload barrier", {
        playbackGeneration, fromTime, activeClipCount: clips.length,
        audioContextStartAt: initialStartAt,
      });
    }
  }

  pause() {
    if (this.mode === null || this.globallyPaused) return;

    const pausePosition = this.freezeGroupClock();
    for (const clipId of this.activeClipIds) {
      this.recordPlaybackDebug(clipId, "stopped", "user-paused", { pausePosition });
    }
    this.globallyPaused = true;

    this.generation++;
    if (this.groupClock) this.groupClock.playbackGeneration = this.generation;
    this.cancelClock();
    this.pausedPads.clear();
    for (const [clipId, pad] of this.padPlaybacks) {
      this.pausedPads.set(clipId, {
        start: pad.start,
        length: pad.length,
        firstIndex: pad.firstIndex,
        lastIndex: pad.lastIndex,
        wait: pad.wait,
        share: pad.share,
        offset: pad.offset,
        barAnchor: pad.barAnchor,
      });
    }
    this.pausedGroups = [...this.groupPlaybacks].map((group) => {
      // Resume with the play in progress (or the next one) at the pause position.
      const items = this.sequenceItems(group.items);
      const resumeWith = group.history.find((event) =>
        event.start + items[event.item].length > pausePosition) ?? group.next;
      return {
        stem: group.stem,
        items: group.items,
        barAnchor: group.barAnchor,
        barLength: group.barLength,
        next: resumeWith,
        lastIndex: group.lastIndex,
        cutAt: group.cutAt,
      };
    });
    this.stopAllGroups();
    this.stopAllSources();

    updateTransport({
      isPlaying: false,
      isBuffering: false,
      isPaused: true,
      currentTime: pausePosition,
      playingClipIds: [...this.activeClipIds],
    });
  }

  async resume() {
    if (this.mode === null || !this.globallyPaused) return;

    const generationBeforeResume = this.generation;
    await resumeAudioContext();
    if (generationBeforeResume !== this.generation || this.mode === null || !this.globallyPaused) return;

    this.globallyPaused = false;
    const resumePosition = this.getPosition();
    const resumeStartAt = getAudioContext().currentTime + 0.05;
    this.beginTimeline(resumePosition, resumeStartAt);

    const generation = this.generation;
    if (this.mode === "arrangement") {
      const dueSections = new Set<string>();
      for (const clipId of this.activeClipIds) {
        const clip = getClipState().clips[clipId];
        if (!clip?.active) this.activeClipIds.delete(clipId);
        else if (clip.endTime > resumePosition && clip.startTime <= resumePosition + 3) {
          dueSections.add(clip.sectionId);
        }
      }
      await Promise.all([...dueSections].map((sectionId) =>
        this.scheduleSection(sectionId, generation, resumeStartAt)));
    } else {
      const grid = this.getBarGrid();
      // Groups come back in phase.
      for (const plan of this.pausedGroups) this.startGroupPlayback(plan, generation);
      for (const clipId of this.activeClipIds) {
        const clip = getClipState().clips[clipId];
        if (!clip?.active) {
          this.activeClipIds.delete(clipId);
          continue;
        }
        if (grid) {
          // Paused pads come back in phase; clips pressed while paused start
          // at the first bar line after resume.
          const plan = this.pausedPads.get(clipId) ??
            this.padPlanFor(clip, grid, nextBarLine(grid, resumePosition));
          void this.resumePad(clip, plan, generation);
          continue;
        }
        this.scheduleClip(
          clip,
          resumePosition,
          resumeStartAt,
          generation,
          this.localPlaybackClipIds.has(clipId) ? "clip-local" : "timeline",
          this.pausedLocalOffsets.get(clipId),
        );
      }
    }

    this.pausedPads.clear();
    this.pausedGroups = [];
    this.syncTransport();

    if (this.sources.size > 0 || this.groupPlaybacks.size > 0 || this.mode === "arrangement") {
      this.startClock();
    }
  }

  /** Seek the shared transport and reschedule every active clip together. */
  seek(position: number) {
    if (this.mode === null || !Number.isFinite(position)) return;

    const nextPosition = Math.max(0, Math.min(position, this.duration));
    if (this.globallyPaused) {
      if (this.groupClock) {
        this.groupClock.sourcePositionFrames = Math.round(nextPosition * this.groupClock.sampleRate);
        this.groupClock.playing = false;
        this.groupClock.playbackGeneration = this.generation;
      }
      this.localPlaybackClipIds.clear();
      this.pausedLocalOffsets.clear();
      this.pausedPads.clear();
      this.pausedGroups = [];
      updateTransport({ currentTime: nextPosition });
      return;
    }

    this.generation++;
    this.localPlaybackClipIds.clear();
    this.pausedLocalOffsets.clear();
    this.pausedPads.clear();
    this.pausedGroups = [];
    this.cancelClock();
    this.stopAllGroups();
    this.stopAllSources();
    if (this.mode === "arrangement") {
      this.activeClipIds = new Set(
        Object.values(getClipState().clips)
          .filter((clip) => clip.active)
          .map((clip) => clip.id),
      );
    }
    const seekStartAt = getAudioContext().currentTime + 0.05;
    this.beginTimeline(nextPosition, seekStartAt);

    const generation = this.generation;
    if (this.mode === "arrangement") {
      const dueSections = new Set<string>();
      for (const clipId of this.activeClipIds) {
        const clip = getClipState().clips[clipId];
        if (!clip?.active) this.activeClipIds.delete(clipId);
        else if (clip.endTime > nextPosition && clip.startTime <= nextPosition + 3) {
          dueSections.add(clip.sectionId);
        }
      }
      for (const sectionId of dueSections) {
        void this.scheduleSection(sectionId, generation, seekStartAt).catch((error) =>
          console.error("[Audio playback] Seek section scheduling failed", { sectionId, error }));
      }
    } else {
      for (const clipId of this.activeClipIds) {
        const clip = getClipState().clips[clipId];
        if (!clip?.active) this.activeClipIds.delete(clipId);
        else this.scheduleClip(clip, nextPosition, seekStartAt, generation);
      }
    }

    this.syncTransport();
    if (this.sources.size > 0 || this.mode === "arrangement") this.startClock();
  }

  async togglePlayback() {
    const transport = getTransportState();

    if (transport.isPlaying) {
      this.pause();
    } else if (transport.isPaused) {
      await this.resume();
    } else if (transport.mode !== null) {
      this.pause();
    } else {
      await this.playArrangement(0);
    }
  }

  stop() {
    for (const clipId of this.activeClipIds) {
      this.recordPlaybackDebug(clipId, "stopped", "user-or-transport-stop", {
        previousMode: this.mode, position: this.getPosition(),
      });
    }
    this.generation++;
    this.pendingClipRequests.clear();
    this.pendingGroupRequests.clear();
    this.cancelClock();
    this.stopAllGroups();
    this.stopAllSources();
    this.localPlaybackClipIds.clear();
    this.synchronizedAuditionStem = null;
    this.synchronizedAuditionClipIds.clear();
    this.pausedLocalOffsets.clear();
    this.pausedPads.clear();
    this.pausedGroups = [];

    this.activeClipIds.clear();

    this.mode = null;
    this.groupClock = null;
    this.duration = 0;
    this.globallyPaused = false;
    this.sectionRetryAt.clear();
    this.sectionRetryCount.clear();

    resetTransport();
  }

  /**
   * Stop any playing clip that no longer exists in the clip store, e.g. after
   * Cut, Join or Split all replaced it with other clips.
   */
  stopRemovedClips() {
    const clips = getClipState().clips;
    const playing = new Set([...this.activeClipIds, ...this.sources.keys(), ...this.pendingClipRequests.keys()]);
    for (const clipId of playing) {
      if (!clips[clipId]?.active) this.pauseClip(clipId);
    }
  }

  // ---- Pad playback: next-bar-line starts and exact-length restart loops ----

  private getBarGrid(): BarGrid | null {
    const timeline = getProjectState().masterTimeline;
    if (!timeline) return null;
    if (this.barGridCache?.bars !== timeline.bars) {
      this.barGridCache = {
        bars: timeline.bars,
        grid: buildBarGrid(timeline.bars, timeline.sampleRate),
      };
    }
    return this.barGridCache.grid;
  }

  /** First and last clips of the song play once: they often hold noise. */
  private isEdgeSection(sectionId: string): boolean {
    const sections = getProjectState().sections;
    if (sections.length < 3) return true;
    let first = sections[0];
    let last = sections[0];
    for (const section of sections) {
      if (section.startSample < first.startSample) first = section;
      if (section.startSample > last.startSample) last = section;
    }
    return sectionId === first.id || sectionId === last.id;
  }

  /** A piece's place in its bar, seconds after the bar line (0 for a whole bar). */
  private padOffset(clip: AudioClip, grid: BarGrid): number {
    const section = getProjectState().completedSections[clip.sectionId];
    const sectionLength = section ? section.endTime - section.startTime : 0;
    if (!section || sectionLength <= 0 || getProjectState().segmentSize === "10sec") return 0;
    return placeInBar(grid, (clip.startTime - section.startTime) / sectionLength);
  }

  /** Whole bars a Wait piece repeats on: one, or more for a longer clip. */
  private waitPeriod(grid: BarGrid, share: number): number {
    return Math.max(1, Math.ceil(share / grid.barLength - 1e-9)) * grid.barLength;
  }

  /**
   * How a piece repeats from bar line `barLine`. Loop: from the line, again
   * straight away. Wait: at its place in the bar, once a bar. Pass
   * `atOwnPlace` when it starts the master clock at its own place in the song.
   */
  private padPlanFor(clip: AudioClip, grid: BarGrid, barLine: number, atOwnPlace = false): PadPlan {
    const ownLength = clip.endTime - clip.startTime;
    const edge = this.isEdgeSection(clip.sectionId);
    const share = edge
      ? ownLength
      : loopLength(grid, ownLength, getProjectState().segmentSize !== "10sec");
    const wait = !clip.loopEnabled && !edge;
    const offset = edge ? 0 : this.padOffset(clip, grid);
    const barAnchor = atOwnPlace ? barLine - offset : barLine;
    return {
      start: wait ? barAnchor + offset : barLine,
      length: wait ? this.waitPeriod(grid, share) : share,
      firstIndex: 0,
      lastIndex: edge ? 0 : Infinity,
      wait,
      share,
      offset,
      barAnchor,
    };
  }

  /**
   * Where a bar or piece playing on its own is, 0 to 1 through it, or null
   * while it waits for its place in the bar. Undefined if it isn't playing on
   * its own (for example in full-song playback).
   */
  getPadProgress(clipId: string, position: number): number | null | undefined {
    const pad = this.padPlaybacks.get(clipId);
    if (!pad) return undefined;
    for (const start of pad.recentStarts) {
      const elapsed = position - start;
      if (elapsed >= 0 && elapsed < pad.playLength) return Math.min(1, elapsed / pad.share);
    }
    return null;
  }

  /** AudioContext time at which the master clock reaches `position`. */
  private positionToContextTime(position: number): number {
    const clock = this.groupClock;
    if (!clock) return Number.NaN;
    return clock.scheduledContextTime + (position - clock.sourcePositionFrames / clock.sampleRate);
  }

  private async loadPadBuffer(clip: AudioClip): Promise<AudioBuffer | null> {
    // A looping piece needs every frame it repeats, so load it whole.
    return this.getClipBuffer(clip) ?? await this.getClipBufferAsync(clip, {
      full: true, priority: 0, timelinePosition: clip.startTime, reason: "playback",
    });
  }

  private async playPadClip(
    requested: AudioClip,
    grid: BarGrid,
    generation: number,
    requestId: number,
    context: AudioContext,
    startMeasurement: { requestStartedAtMs: number; resumeDurationMs: number },
  ) {
    let buffer: AudioBuffer | null;
    try {
      buffer = await this.loadPadBuffer(requested);
    } catch (error) {
      if (import.meta.env.DEV) console.error("[Audio timing] segment load failed", { clipId: requested.id, error });
      if (this.pendingClipRequests.get(requested.id) === requestId) this.pendingClipRequests.delete(requested.id);
      return;
    }
    if (generation !== this.generation || this.pendingClipRequests.get(requested.id) !== requestId) return;
    this.pendingClipRequests.delete(requested.id);
    const clip = getClipState().clips[requested.id];
    if (!clip?.active || !buffer || this.activeClipIds.has(clip.id)) return;

    const scheduleAt = context.currentTime + PAD_MINIMUM_LEAD_SECONDS;
    let start: number;
    let startsAtOwnPlace = false;
    if (this.mode === null) {
      // The first clip starts straight away, from its own start, and starts
      // the master clock at its place in the song.
      this.mode = "clip";
      this.duration = this.getArrangementDuration();
      this.beginTimeline(clip.startTime, scheduleAt);
      start = clip.startTime;
      startsAtOwnPlace = true;
    } else {
      if (this.duration === 0) this.duration = this.getArrangementDuration();
      if (this.globallyPaused) {
        // Started at the first bar line after resume.
        this.activeClipIds.add(clip.id);
        this.syncTransport();
        return;
      }
      start = nextBarLine(grid, this.getPositionAtContextTime(scheduleAt));
    }

    this.activeClipIds.add(clip.id);
    this.pausedLocalOffsets.delete(clip.id);
    if (import.meta.env.DEV) {
      console.debug("[Audio timing] pad play request", {
        clipId: clip.id, stem: clip.stem, clipStartTime: clip.startTime,
        globalTimelinePosition: this.getPosition(), padStart: start,
        requestToScheduleMs: performance.now() - startMeasurement.requestStartedAtMs,
      });
    }
    if (!this.startPadPlayback(clip, buffer, this.padPlanFor(clip, grid, start, startsAtOwnPlace), this.generation)) {
      this.activeClipIds.delete(clip.id);
    }
    this.syncTransport();
    if (this.activeClipIds.size > 0) this.startClock();
  }

  private async resumePad(clip: AudioClip, plan: PadPlan, generation: number) {
    let buffer: AudioBuffer | null = null;
    try {
      buffer = await this.loadPadBuffer(clip);
    } catch (error) {
      console.error("[Audio playback] Could not load pad audio on resume:", error);
    }
    if (generation !== this.generation || this.globallyPaused ||
      !this.activeClipIds.has(clip.id) || this.padPlaybacks.has(clip.id)) return;
    const current = getClipState().clips[clip.id];
    if (!current?.active || !buffer ||
      !this.startPadPlayback(current, buffer, plan, generation)) {
      this.activeClipIds.delete(clip.id);
      this.localPlaybackClipIds.delete(clip.id);
    } else if (current.loopEnabled === plan.wait) {
      // Loop or Wait was pressed while paused.
      const pad = this.padPlaybacks.get(clip.id);
      if (pad) this.setPadLoop(pad, current.loopEnabled);
    }
    this.syncTransport();
    if (this.activeClipIds.size > 0) this.startClock();
  }

  /** Create the piece's record and queue its first repeats. */
  private startPadPlayback(clip: AudioClip, buffer: AudioBuffer, plan: PadPlan, generation: number): boolean {
    const context = getAudioContext();
    const sourceRate = getProjectState().completedSections[clip.sectionId]?.sampleRate ?? buffer.sampleRate;
    const startFrame = mapSourceSampleRate(clip.sourceStartSample, sourceRate, buffer.sampleRate);
    const mappedEnd = mapSourceSampleRate(clip.sourceEndSample, sourceRate, buffer.sampleRate);
    if (startFrame === null || mappedEnd === null) return false;
    const endFrame = Math.min(buffer.length, mappedEnd);
    if (endFrame <= startFrame) return false;

    // Resume mid-loop: begin with the repeat playing at the clock's position.
    const firstIndex = Math.max(plan.firstIndex,
      repeatIndexAt(plan.start, plan.length, this.getPositionAtContextTime(context.currentTime)));
    if (firstIndex > plan.lastIndex) return false;

    this.advanceClipGeneration(clip.id);
    const mix = context.createGain();
    mix.gain.value = this.effectiveStemGain(clip.stem);
    mix.connect(context.destination);
    let diagnosticAnalyser: AnalyserNode | null = null;
    let diagnosticSilence: GainNode | null = null;
    if (import.meta.env.DEV) {
      // Same development-only tap as timeline sources.
      diagnosticAnalyser = context.createAnalyser();
      diagnosticAnalyser.fftSize = 4096;
      diagnosticAnalyser.smoothingTimeConstant = 0;
      diagnosticSilence = context.createGain();
      diagnosticSilence.gain.value = 0;
      mix.connect(diagnosticAnalyser);
      diagnosticAnalyser.connect(diagnosticSilence);
      diagnosticSilence.connect(context.destination);
    }

    const sourceStart = startFrame / buffer.sampleRate;
    const pad: PadPlayback = {
      ...plan,
      firstIndex,
      clipId: clip.id,
      stem: clip.stem,
      buffer,
      sourceStart,
      playLength: Math.min(plan.share, (endFrame - startFrame) / buffer.sampleRate),
      nextIndex: firstIndex,
      queued: new Map(),
      recentStarts: [],
      mix,
      diagnosticAnalyser,
      diagnosticSilence,
      generation,
    };
    this.padPlaybacks.set(clip.id, pad);
    this.topUpPad(pad, true);
    const handle = pad.queued.keys().next().value as AudioBufferSourceNode | undefined;
    if (!handle) {
      this.stopPad(clip.id);
      return false;
    }

    // One stable entry per piece: the button, playhead and clock read these,
    // and they never change from one repeat to the next.
    this.sources.set(clip.id, handle);
    this.sourceMixNodes.set(clip.id, { stem: clip.stem, node: mix, diagnosticAnalyser, diagnosticSilence });
    this.sourceSchedules.set(clip.id, {
      scheduledTime: this.positionToContextTime(plan.start),
      sourceOffset: sourceStart,
      playbackRate: 1,
      sourceStart,
      sourceEnd: sourceStart + pad.playLength,
      loop: pad.lastIndex === Infinity,
      timelinePositionAtStart: plan.start,
      groupId: this.getGroupId(),
      generation,
      clipGeneration: this.clipPlaybackGenerations.get(clip.id) ?? 0,
    });
    this.localPlaybackClipIds.add(clip.id);
    this.recordPlaybackDebug(clip.id, "playing", "pad-playback-started", {
      stem: clip.stem, start: plan.start, length: plan.length, firstIndex,
      lastIndex: plan.lastIndex, playLength: pad.playLength,
    });
    this.ensurePadTimer();
    return true;
  }

  /** Queue every repeat that starts within the look-ahead. */
  private topUpPad(pad: PadPlayback, force = false) {
    if (pad.generation !== this.generation || this.globallyPaused ||
      this.padPlaybacks.get(pad.clipId) !== pad || !this.groupClock) return;
    const context = getAudioContext();
    const horizon = context.currentTime + PAD_LOOKAHEAD_SECONDS;
    // The clock does not run before its scheduled start (e.g. just after resume).
    const earliest = Math.max(context.currentTime + 0.01, this.groupClock.scheduledContextTime);
    const keepAfter = this.getPosition() - 10;
    pad.recentStarts = pad.recentStarts.filter((start) => start + pad.length > keepAfter);
    while (pad.nextIndex <= pad.lastIndex) {
      const index = pad.nextIndex;
      const startPosition = repeatStart(pad.start, pad.length, index);
      let when = this.positionToContextTime(startPosition);
      if (!Number.isFinite(when)) return;
      if (when > horizon && !(force && pad.queued.size === 0)) break;
      pad.nextIndex++;
      let offset = 0;
      if (when < earliest) {
        // Late (resume mid-repeat, or a starved queue): join in phase.
        offset = earliest - when;
        when = earliest;
      }
      const duration = pad.playLength - offset;
      if (duration <= 1 / pad.buffer.sampleRate) continue;
      const source = context.createBufferSource();
      source.buffer = pad.buffer;
      source.playbackRate.value = 1;
      source.connect(pad.mix);
      source.start(when, pad.sourceStart + offset, duration);
      pad.queued.set(source, index);
      pad.recentStarts.push(startPosition);
      source.onended = () => this.handlePadRepeatEnded(pad, source);
    }
  }

  private handlePadRepeatEnded(pad: PadPlayback, source: AudioBufferSourceNode) {
    source.disconnect();
    pad.queued.delete(source);
    if (this.padPlaybacks.get(pad.clipId) !== pad) return;
    // The end of one repeat is not the clip stopping while more are due.
    if (pad.queued.size > 0 || pad.nextIndex <= pad.lastIndex) return;
    this.recordPlaybackDebug(pad.clipId, "ended", "pad-last-repeat-ended", { lastIndex: pad.lastIndex });
    this.stopPad(pad.clipId);
    this.activeClipIds.delete(pad.clipId);
    this.localPlaybackClipIds.delete(pad.clipId);
    this.syncTransport();
  }

  /**
   * Loop or Wait pressed on a playing bar or piece. The repeat sounding
   * finishes; the next one follows straight away (Loop, on its beat) or at
   * its place in the bar (Wait).
   */
  private setPadLoop(pad: PadPlayback, enabled: boolean) {
    if (this.globallyPaused) return;
    const grid = this.getBarGrid();
    if (pad.lastIndex !== Infinity || !grid || pad.wait === !enabled) return;
    const position = this.getPosition();
    const earliest = this.getPositionAtContextTime(getAudioContext().currentTime + PAD_MINIMUM_LEAD_SECONDS);
    const current = repeatIndexAt(pad.start, pad.length, position);
    const started = current >= pad.firstIndex;
    // Repeats queued but not started are worked out again.
    for (const [source, index] of pad.queued) {
      if (index <= current) continue;
      source.onended = null;
      try { source.stop(); } catch { /* not started */ }
      source.disconnect();
      pad.queued.delete(source);
    }
    pad.recentStarts = pad.recentStarts.filter((start) => start <= position);

    const currentStart = repeatStart(pad.start, pad.length, current);
    const after = Math.max(earliest, started ? currentStart + pad.share : earliest);
    let nextStart: number;
    if (enabled) {
      // Loop: again straight away, on its own beat.
      const from = started ? currentStart : pad.barAnchor;
      nextStart = from + Math.ceil((after - from) / pad.share - 1e-9) * pad.share;
    } else {
      // Wait: at its place in the next bar where that is still to come.
      nextStart = pad.barAnchor + pad.offset +
        Math.ceil((after - pad.barAnchor - pad.offset) / grid.barLength - 1e-9) * grid.barLength;
    }
    const next = started ? current + 1 : pad.firstIndex;
    pad.wait = !enabled;
    pad.length = enabled ? pad.share : this.waitPeriod(grid, pad.share);
    pad.start = nextStart - next * pad.length;
    pad.firstIndex = next;
    pad.nextIndex = next;
    this.topUpPad(pad, pad.queued.size === 0);

    const schedule = this.sourceSchedules.get(pad.clipId);
    if (schedule) schedule.timelinePositionAtStart = pad.start;
    this.syncTransport();
  }

  private stopPad(clipId: string) {
    const pad = this.padPlaybacks.get(clipId);
    if (!pad) return;
    this.padPlaybacks.delete(clipId);
    for (const source of pad.queued.keys()) {
      source.onended = null;
      try { source.stop(); } catch { /* already ended */ }
      source.disconnect();
    }
    pad.queued.clear();
    pad.mix.disconnect();
    pad.diagnosticAnalyser?.disconnect();
    pad.diagnosticSilence?.disconnect();
    this.sources.delete(clipId);
    this.sourceMixNodes.delete(clipId);
    this.sourceSchedules.delete(clipId);
    this.clearPadTimerIfIdle();
  }

  private clearPadTimerIfIdle() {
    if (this.padPlaybacks.size === 0 && this.groupPlaybacks.size === 0 && this.padTimer !== null) {
      clearTimeout(this.padTimer);
      this.padTimer = null;
    }
  }

  /** Tops up pads and groups. */
  private ensurePadTimer() {
    if (this.padTimer !== null) return;
    const tick = () => {
      this.padTimer = null;
      for (const pad of this.padPlaybacks.values()) this.topUpPad(pad);
      for (const group of this.groupPlaybacks) this.topUpGroup(group);
      if (this.padPlaybacks.size > 0 || this.groupPlaybacks.size > 0) {
        this.padTimer = setTimeout(tick, PAD_TOPUP_INTERVAL_MS);
      }
    };
    this.padTimer = setTimeout(tick, PAD_TOPUP_INTERVAL_MS);
  }

  // ---- Group play: a list of bars and pieces per stem, in song order ----

  /**
   * Play a group on each stem given: its bars and pieces in song order, each
   * joining on by its Loop button (Loop: no gap; Wait: at its place in the
   * bar), all stems starting on the same bar line. Each group takes over its
   * stem at that line. It loops until Stop. Returns false if nothing started.
   */
  async playGroups(
    requests: ReadonlyArray<{ stem: StemName; clipIds: readonly string[] }>,
    firstPiece?: { stem: StemName; clipId: string },
  ): Promise<boolean> {
    const project = getProjectState();
    const clips = getClipState().clips;
    const byStem = new Map<StemName, string[]>();
    for (const request of requests) {
      const pieces = request.clipIds
        .map((clipId) => clips[clipId])
        .filter((clip): clip is AudioClip => Boolean(clip?.active && clip.stem === request.stem));
      const ordered = orderGroupPieces(request.clipIds, pieces, project.sections);
      // The one pressed plays first; the rest follow in song order and wrap round.
      const ids = firstPiece?.stem === request.stem ? startAt(ordered, firstPiece.clipId) : ordered;
      if (ids.length > 0) byStem.set(request.stem, ids);
      else byStem.delete(request.stem);
    }
    if (byStem.size === 0 || !this.getBarGrid()) return false;
    if (this.globallyPaused) {
      if (import.meta.env.DEV) console.warn("[Audio timing] group play ignored while paused");
      return false;
    }

    const generation = this.generation;
    const requestId = ++this.requestSequence;
    for (const stem of byStem.keys()) this.pendingGroupRequests.set(stem, requestId);
    const isCurrent = (stem: StemName) =>
      generation === this.generation && this.pendingGroupRequests.get(stem) === requestId;

    let context: AudioContext;
    const loaded = new Map<StemName, GroupItem[]>();
    try {
      context = await resumeAudioContext();
      // Every bar and piece of the group is loaded before anything is scheduled.
      await Promise.all([...byStem].map(async ([stem, clipIds]) => {
        loaded.set(stem, await Promise.all(clipIds.map((clipId) => this.loadGroupItem(clipId))));
      }));
    } catch (error) {
      console.error("[Audio playback] Could not load group audio:", error);
      for (const stem of byStem.keys()) {
        if (this.pendingGroupRequests.get(stem) === requestId) this.pendingGroupRequests.delete(stem);
      }
      return false;
    }

    const grid = this.mode === "arrangement" ? null : this.getBarGrid();
    const ready = [...loaded].filter(([stem]) => isCurrent(stem));
    for (const [stem] of ready) this.pendingGroupRequests.delete(stem);
    if (!grid || this.globallyPaused || ready.length === 0) return false;

    const scheduleAt = context.currentTime + PAD_MINIMUM_LEAD_SECONDS;
    let barLine: number;
    const firstEvents = (line: number) => ready.map(([stem, items]) =>
      [stem, items, firstEvent(this.sequenceItems(items), line, grid.barLength)] as const);
    let plans: ReturnType<typeof firstEvents>;
    if (this.mode === null) {
      // Nothing playing: start straight away, and start the master clock at
      // the first bar's place in the song, as a single bar does.
      barLine = Math.min(...ready.map(([, items]) =>
        project.completedSections[clips[items[0].clipId]?.sectionId ?? ""]?.startTime ?? Infinity));
      if (!Number.isFinite(barLine)) return false;
      plans = firstEvents(barLine);
      this.mode = "clip";
      this.duration = this.getArrangementDuration();
      // A first piece on Wait plays at its place in the bar: start the clock there.
      this.beginTimeline(Math.min(...plans.map(([, , event]) => event.start)), scheduleAt);
    } else {
      if (this.duration === 0) this.duration = this.getArrangementDuration();
      barLine = nextBarLine(grid, this.getPositionAtContextTime(scheduleAt));
      plans = firstEvents(barLine);
    }

    let started = false;
    for (const [stem, items, next] of plans) {
      // A new group replaces the stem's group; single bars keep playing.
      this.cutGroups(stem, barLine);
      started = this.startGroupPlayback({
        stem,
        items,
        barAnchor: barLine,
        barLength: grid.barLength,
        next,
        lastIndex: Infinity,
        cutAt: Infinity,
      }, this.generation) || started;
    }
    this.syncTransport();
    if (started) this.startClock();
    return started;
  }

  /** Stop the group on a stem: the one sounding finishes, nothing after it plays. */
  stopGroup(stem: StemName) {
    this.pendingGroupRequests.delete(stem);
    this.pausedGroups = this.pausedGroups.filter((plan) => plan.stem !== stem);
    const position = this.getPosition();
    for (const group of [...this.groupPlaybacks]) {
      if (group.stem !== stem) continue;
      const events = [...group.history, group.next];
      group.lastIndex = Math.min(group.lastIndex,
        stopIndex(events, this.sequenceItems(group.items), position));
      this.trimGroupQueue(group);
    }
    this.syncTransport();
  }

  /** Whether a group still going on `stem` (not stopped or taken over) includes this bar or piece. */
  isInPlayingGroup(stem: StemName, clipId: string): boolean {
    for (const group of this.groupPlaybacks) {
      if (group.stem === stem && group.cutAt === Infinity && group.lastIndex >= group.next.index &&
        group.items.some((item) => item.clipId === clipId)) return true;
    }
    return false;
  }

  /**
   * A Loop button in a playing group was pressed: plays not started yet are
   * worked out again, so the change applies from the next one.
   */
  retimeGroup(stem: StemName) {
    const now = getAudioContext().currentTime + PAD_MINIMUM_LEAD_SECONDS;
    for (const group of this.groupPlaybacks) {
      if (group.stem !== stem || group.cutAt !== Infinity || group.lastIndex !== Infinity) continue;
      let firstDropped: SequenceEvent | null = null;
      for (const [source, event] of [...group.queued]) {
        if (this.positionToContextTime(event.start) <= now) continue;
        source.onended = null;
        try { source.stop(); } catch { /* not started */ }
        source.disconnect();
        group.queued.delete(source);
        if (!firstDropped || event.index < firstDropped.index) firstDropped = event;
      }
      const from = firstDropped?.index ?? group.next.index;
      group.history = group.history.filter((event) => event.index < from);
      const items = this.sequenceItems(group.items);
      const last = group.history.at(-1);
      group.next = last
        ? followingEvent(items, last, group.barAnchor, group.barLength)
        : firstEvent(items, group.barAnchor, group.barLength);
      this.topUpGroup(group, true);
    }
  }

  /** The bars and pieces of each stem's playing group, for the screen. */
  private groupClipIdsByStem(): TransportState["groupClipIds"] {
    const clipIds: TransportState["groupClipIds"] = {};
    for (const group of this.groupPlaybacks) {
      // A group being replaced keeps its pieces only until the new one is listed.
      if (clipIds[group.stem] && group.cutAt !== Infinity) continue;
      clipIds[group.stem] = group.items.map((item) => item.clipId);
    }
    return clipIds;
  }

  /**
   * The bar or piece the group on a stem is sounding at `position`, and how far
   * through it is (0 to 1), read from the master clock. Null between plays.
   */
  getGroupPosition(stem: StemName, position = this.getPosition()): { clipId: string; progress: number } | null {
    const groups: Array<{ items: GroupItem[]; events: SequenceEvent[]; cutAt: number }> = this.globallyPaused
      ? this.pausedGroups.filter((plan) => plan.stem === stem)
        .map((plan) => ({ items: plan.items, events: [plan.next], cutAt: plan.cutAt }))
      : [...this.groupPlaybacks].filter((group) => group.stem === stem)
        .map((group) => ({ items: group.items, events: group.history, cutAt: group.cutAt }));
    for (const group of groups) {
      if (position >= group.cutAt - BAR_LINE_TOLERANCE_SECONDS) continue;
      for (const event of group.events) {
        const item = group.items[event.item];
        const elapsed = position - event.start;
        if (item && elapsed >= 0 && elapsed < item.playLength) {
          return { clipId: item.clipId, progress: Math.min(1, elapsed / item.length) };
        }
      }
    }
    return null;
  }

  /** How each item joins on, read from its Loop button now. */
  private sequenceItems(items: readonly GroupItem[]): SequenceItem[] {
    const clips = getClipState().clips;
    return items.map((item) => ({
      length: item.length,
      offset: item.offset,
      wait: clips[item.clipId]?.loopEnabled === false,
    }));
  }

  /** One bar or piece, loaded in full, with its length and place in its bar. */
  private async loadGroupItem(clipId: string): Promise<GroupItem> {
    const clip = getClipState().clips[clipId];
    const grid = this.getBarGrid();
    if (!clip || !grid) throw new Error(`No audio for ${clipId}.`);
    const buffer = await this.loadPadBuffer(clip);
    if (!buffer) throw new Error(`No audio for ${clipId}.`);
    const section = getProjectState().completedSections[clip.sectionId];
    const sourceRate = section?.sampleRate ?? buffer.sampleRate;
    const startFrame = mapSourceSampleRate(clip.sourceStartSample, sourceRate, buffer.sampleRate) ?? 0;
    const mappedEnd = mapSourceSampleRate(clip.sourceEndSample, sourceRate, buffer.sampleRate) ?? buffer.length;
    const endFrame = Math.min(buffer.length, mappedEnd);
    if (endFrame <= startFrame) throw new Error(`No audio for ${clipId}.`);
    const sectionLength = section ? section.endTime - section.startTime : 0;
    const length = loopLength(grid, clip.endTime - clip.startTime);
    return {
      clipId,
      buffer,
      sourceStart: startFrame / buffer.sampleRate,
      playLength: Math.min(length, (endFrame - startFrame) / buffer.sampleRate),
      length,
      offset: section && sectionLength > 0
        ? placeInBar(grid, (clip.startTime - section.startTime) / sectionLength)
        : 0,
    };
  }

  /** Create the group's record and queue its first plays. */
  private startGroupPlayback(plan: GroupPlan, generation: number): boolean {
    if (plan.next.index > plan.lastIndex) return false;
    const context = getAudioContext();
    const mix = context.createGain();
    mix.gain.value = this.effectiveStemGain(plan.stem);
    mix.connect(context.destination);
    const group: GroupPlayback = {
      ...plan,
      history: [],
      queued: new Map(),
      mix,
      generation,
    };
    this.groupPlaybacks.add(group);
    this.topUpGroup(group, true);
    if (group.queued.size === 0) {
      this.removeGroup(group);
      return false;
    }
    this.recordPlaybackDebug(`group:${plan.stem}`, "playing", "group-playback-started", {
      stem: plan.stem, clipIds: plan.items.map((item) => item.clipId), barAnchor: plan.barAnchor,
      first: plan.next,
    });
    this.ensurePadTimer();
    return true;
  }

  /** Queue every play that starts within the look-ahead. */
  private topUpGroup(group: GroupPlayback, force = false) {
    if (group.generation !== this.generation || this.globallyPaused ||
      !this.groupPlaybacks.has(group) || !this.groupClock) return;
    const context = getAudioContext();
    const horizon = context.currentTime + PAD_LOOKAHEAD_SECONDS;
    const earliest = Math.max(context.currentTime + 0.01, this.groupClock.scheduledContextTime);
    const cutEnd = this.positionToContextTime(group.cutAt);
    const items = this.sequenceItems(group.items);
    // Plays this long ago are no longer needed for the playhead or Stop.
    const keepAfter = this.getPosition() - 10;
    group.history = group.history.filter((event) => event.start + items[event.item].length > keepAfter);
    while (group.next.index <= group.lastIndex) {
      const event = group.next;
      const item = group.items[event.item];
      if (event.start >= group.cutAt - BAR_LINE_TOLERANCE_SECONDS) {
        group.lastIndex = event.index - 1;
        break;
      }
      let when = this.positionToContextTime(event.start);
      if (!Number.isFinite(when)) return;
      if (when > horizon && !(force && group.queued.size === 0)) break;
      group.next = followingEvent(items, event, group.barAnchor, group.barLength);
      let offset = 0;
      if (when < earliest) {
        // Late (resume mid-piece, or a starved queue): join in phase.
        offset = earliest - when;
        when = earliest;
      }
      const duration = Math.min(item.playLength - offset, cutEnd - when);
      if (duration <= 1 / item.buffer.sampleRate) continue;
      const source = context.createBufferSource();
      source.buffer = item.buffer;
      source.playbackRate.value = 1;
      source.connect(group.mix);
      source.start(when, item.sourceStart + offset, duration);
      group.queued.set(source, event);
      group.history.push(event);
      source.onended = () => this.handleGroupSlotEnded(group, source);
    }
    if (group.queued.size === 0 && group.next.index > group.lastIndex) this.removeGroup(group);
  }

  private handleGroupSlotEnded(group: GroupPlayback, source: AudioBufferSourceNode) {
    source.disconnect();
    group.queued.delete(source);
    if (!this.groupPlaybacks.has(group)) return;
    if (group.queued.size > 0 || group.next.index <= group.lastIndex) return;
    this.recordPlaybackDebug(`group:${group.stem}`, "ended", "group-last-slot-ended", { lastIndex: group.lastIndex });
    this.removeGroup(group);
    this.syncTransport();
  }

  /** Cancel every queued play after `lastIndex`; the group ends if none are left. */
  private trimGroupQueue(group: GroupPlayback) {
    for (const [source, event] of group.queued) {
      if (event.index <= group.lastIndex) continue;
      source.onended = null;
      try { source.stop(); } catch { /* not started */ }
      source.disconnect();
      group.queued.delete(source);
    }
    group.history = group.history.filter((event) => event.index <= group.lastIndex);
    if (group.queued.size === 0 && group.next.index > group.lastIndex) this.removeGroup(group);
  }

  /** Groups on `stem` stop at bar line `at`, where something else takes over. */
  private cutGroups(stem: StemName, at: number) {
    const cutEnd = this.positionToContextTime(at);
    for (const group of [...this.groupPlaybacks]) {
      if (group.stem !== stem || group.cutAt <= at) continue;
      group.cutAt = at;
      const after = [...group.history, group.next]
        .filter((event) => event.start >= at - BAR_LINE_TOLERANCE_SECONDS)
        .map((event) => event.index);
      if (after.length > 0) group.lastIndex = Math.min(group.lastIndex, Math.min(...after) - 1);
      this.trimGroupQueue(group);
      // The bar or piece in progress stops exactly at the takeover line.
      for (const source of group.queued.keys()) source.stop(cutEnd);
    }
    this.pausedGroups = this.pausedGroups.filter((plan) => plan.stem !== stem || plan.next.start >= at);
  }

  private removeGroup(group: GroupPlayback) {
    if (!this.groupPlaybacks.delete(group)) return;
    for (const source of group.queued.keys()) {
      source.onended = null;
      try { source.stop(); } catch { /* already ended */ }
      source.disconnect();
    }
    group.queued.clear();
    group.mix.disconnect();
    this.clearPadTimerIfIdle();
  }

  private stopAllGroups() {
    for (const group of [...this.groupPlaybacks]) this.removeGroup(group);
  }

  private getCurrentSourceOffset(clipId: string): number {
    const schedule = this.sourceSchedules.get(clipId);
    if (!schedule) return 0;

    const elapsed = Math.max(0, getAudioContext().currentTime - schedule.scheduledTime);
    const clip = getClipState().clips[clipId];
    const sampleRate = clip ? this.getClipBuffer(clip)?.sampleRate : undefined;
    const rate = sampleRate ?? getAudioContext().sampleRate;
    let offset = Math.round((schedule.sourceOffset + elapsed * schedule.playbackRate) * rate) / rate;
    if (schedule.loop && offset >= schedule.sourceEnd) {
      offset = schedule.sourceStart +
        ((offset - schedule.sourceStart) % (schedule.sourceEnd - schedule.sourceStart));
    }
    return Math.max(schedule.sourceStart, Math.min(offset, schedule.sourceEnd));
  }
}

export const audioEngine = new AudioEngine();

if (import.meta.env.DEV) {
  Object.defineProperty(window, "__DUBPAD_AUDIO_DEBUG__", {
    configurable: true,
    value: () => audioEngine.getDiagnostics(),
  });
}
