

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
} from "../../stores/transport.store";

type SharedTransportClock = {
  groupId: string;
  sourcePositionFrames: number;
  sampleRate: number;
  playing: boolean;
  scheduledContextTime: number;
  playbackGeneration: number;
  loopBoundaries?: { startFrame: number; endFrame: number };
};

class AudioEngine {
  private sources = new Map<string, AudioBufferSourceNode>();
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
  private remoteBufferLoads = new Map<string, Promise<AudioBuffer | null>>();
  private remoteBufferKeys = new Set<string>();
  private readonly maxRemoteBuffers = 24;
  private activeRemoteLoads = 0;
  private remoteLoadWaiters: Array<() => void> = [];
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
  private waitingForAudio = false;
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
    this.remoteBufferLoads.clear();
    this.remoteBufferKeys.clear();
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
      activeClipIds: [...this.activeClipIds],
      schedulingClipIds: [...this.schedulingClipIds],
      pausedClipOffsets: Object.fromEntries(this.pausedLocalOffsets),
      clipPlaybackGenerations: Object.fromEntries(this.clipPlaybackGenerations),
      pendingRemoteLoads: this.remoteBufferLoads.size,
      activeRemoteLoads: this.activeRemoteLoads,
      waitingRemoteLoads: this.remoteLoadWaiters.length,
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
    if (this.globallyPaused || this.waitingForAudio || context.state !== "running") {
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
    if (!clock || !clock.playing || this.globallyPaused || this.waitingForAudio ||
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
    if (!clock.playing || this.globallyPaused || this.waitingForAudio) {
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

  /** Any active stem joins the same project transport clock. */
  private hasSharedGroupPeer(clipId: string): boolean {
    const clip = getClipState().clips[clipId];
    if (!clip) return false;
    return [...this.activeClipIds].some((activeId) => {
      const activeClip = getClipState().clips[activeId];
      return activeId !== clipId && activeClip?.active;
    });
  }

  /** Same-stem peers use the dedicated synchronized source-start audition. */
  private hasSameStemPeer(clipId: string): boolean {
    const clip = getClipState().clips[clipId];
    if (!clip) return false;
    return [...this.activeClipIds].some((activeId) => {
      const activeClip = getClipState().clips[activeId];
      return activeId !== clipId && activeClip?.active && activeClip.stem === clip.stem;
    }) || (
      this.synchronizedAuditionStem === clip.stem &&
      [...this.activeClipIds].some((activeId) =>
        getClipState().clips[activeId]?.stem === clip.stem
      )
    );
  }

  /** A cross-stem peer means this is a mix, not an isolated stem audition. */
  private hasOtherStemPeer(clipId: string): boolean {
    const clip = getClipState().clips[clipId];
    if (!clip) return false;
    return [...this.activeClipIds].some((activeId) => {
      const activeClip = getClipState().clips[activeId];
      return activeId !== clipId && activeClip?.active && activeClip.stem !== clip.stem;
    });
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
    return this.preparedBuffers.get(`${clip.sectionId}:${clip.stem}`) ?? null;
  }

  /** Warm an individual clip before an intentional pointer/keyboard activation. */
  async prepareClip(clipId: string) {
    const clip = getClipState().clips[clipId];
    if (!clip?.active || this.getClipBuffer(clip)) return;
    await this.getClipBufferAsync(clip);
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
    const buffer = await this.getClipBufferAsync(clip);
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

  private async acquireRemoteLoadSlot(): Promise<() => void> {
    if (this.activeRemoteLoads < 4) {
      this.activeRemoteLoads++;
    } else {
      await new Promise<void>((resolve) => this.remoteLoadWaiters.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.remoteLoadWaiters.shift();
      if (next) next();
      else this.activeRemoteLoads = Math.max(0, this.activeRemoteLoads - 1);
    };
  }

  private async getClipBufferAsync(clip: AudioClip): Promise<AudioBuffer | null> {
    const key = `${clip.sectionId}:${clip.stem}`;
    const cached = this.preparedBuffers.get(key);
    if (cached) {
      if (this.remoteBufferKeys.has(key)) {
        this.remoteBufferKeys.delete(key);
        this.remoteBufferKeys.add(key);
      }
      return cached;
    }
    const source = getProjectState().completedSections[clip.sectionId]?.serverStems?.[clip.stem];
    if (!source) return null;
    const pending = this.remoteBufferLoads.get(key);
    if (pending) return pending;

    const load = (async () => {
      const preparationStartedAt = performance.now();
      const releaseSlot = await this.acquireRemoteLoadSlot();
      const queueMs = performance.now() - preparationStartedAt;
      try {
        const context = getAudioContext();
        const decodedParts: Array<{ decoded: AudioBuffer; startFrame: number; endFrame: number }> = [];
        let fetchMs = 0;
        let decodeMs = 0;
        let bytesFetched = 0;
        let previousEndSample: number | null = null;
        const sourceOriginSample = source.parts[0]?.startSample ?? 0;
        for (const part of source.parts) {
          if (previousEndSample !== null && part.startSample !== previousEndSample) {
            throw new Error(`Server stem block ${clip.sectionId} has a gap or overlap between source segments.`);
          }
          if (part.sampleRate !== source.sampleRate || part.endSample - part.startSample !== part.frames) {
            throw new Error(`Server stem block ${clip.sectionId} has inconsistent source-frame metadata.`);
          }
          const fetchStartedAt = performance.now();
          const response = await fetch(part.url);
          if (!response.ok) throw new Error(`Could not fetch ${clip.stem} segment ${clip.sectionId} (${response.status}).`);
          const bytes = await response.arrayBuffer();
          fetchMs += performance.now() - fetchStartedAt;
          bytesFetched += bytes.byteLength;
          const decodeStartedAt = performance.now();
          const decoded = await context.decodeAudioData(bytes);
          decodeMs += performance.now() - decodeStartedAt;
          if (decoded.numberOfChannels !== part.channels) {
            throw new Error(`Decoded ${clip.stem} segment channel count does not match its manifest.`);
          }
          // Map absolute source boundaries, not each segment duration. Independent
          // decodeAudioData calls can round resampled segment lengths differently;
          // concatenating those rounded lengths accumulates per-part timing error.
          const startFrame = mapSourceSampleRate(part.startSample - sourceOriginSample, source.sampleRate, context.sampleRate);
          const endFrame = mapSourceSampleRate(part.endSample - sourceOriginSample, source.sampleRate, context.sampleRate);
          if (startFrame === null || endFrame === null || endFrame <= startFrame) {
            throw new Error(`Server stem block ${clip.sectionId} has invalid mapped frame boundaries.`);
          }
          decodedParts.push({ decoded, startFrame, endFrame });
          previousEndSample = part.endSample;
        }
        if (!decodedParts.length) return null;
        const totalFrames = mapSourceSampleRate(source.frames, source.sampleRate, context.sampleRate);
        if (totalFrames === null || totalFrames <= 0) {
          throw new Error(`Server stem block ${clip.sectionId} has an invalid total frame count.`);
        }
        const channels = Math.min(2, source.channels);
        const combined = context.createBuffer(channels, totalFrames, context.sampleRate);
        const assemblyStartedAt = performance.now();
        for (const { decoded, startFrame, endFrame } of decodedParts) {
          const targetFrames = endFrame - startFrame;
          for (let channel = 0; channel < channels; channel++) {
            const input = decoded.getChannelData(channel);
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
        }
        const assemblyMs = performance.now() - assemblyStartedAt;
      this.preparedBuffers.set(key, combined);
      this.remoteBufferKeys.add(key);
      while (this.remoteBufferKeys.size > this.maxRemoteBuffers) {
        const oldest = this.remoteBufferKeys.values().next().value as string | undefined;
        if (!oldest) break;
        this.remoteBufferKeys.delete(oldest);
        this.preparedBuffers.delete(oldest);
      }
      if (import.meta.env.DEV) {
        this.lastBufferPreparation = {
          sectionId: clip.sectionId,
          stem: clip.stem,
          partCount: source.parts.length,
          bytesFetched,
          queueMs,
          fetchMs,
          decodeMs,
          assemblyMs,
          totalMs: performance.now() - preparationStartedAt,
          sampleRate: combined.sampleRate,
          frames: combined.length,
          durationSeconds: combined.duration,
        };
        console.debug("[Audio performance] remote buffer ready", this.lastBufferPreparation);
      }
        return combined;
      } finally {
        releaseSlot();
      }
    })();
    this.remoteBufferLoads.set(key, load);
    try {
      return await load;
    } finally {
      if (this.remoteBufferLoads.get(key) === load) this.remoteBufferLoads.delete(key);
    }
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
    const requestContextTime = getAudioContext().currentTime;

    const clipDuration = clip.endTime - clip.startTime;

    if (clipDuration <= 0) return;

    let buffer = this.getClipBuffer(clip);
    if (!buffer) {
      try {
        buffer = await this.getClipBufferAsync(clip);
      } catch (error) {
        console.error("[Audio playback] Could not load server segment:", error);
        return;
      }
      if (!buffer || generation !== this.generation ||
        !this.isCurrentClipGeneration(clip.id, clipGeneration) ||
        this.sources.has(clip.id) || !getClipState().clips[clip.id]?.active) return;
      const context = getAudioContext();
      if (scheduleMode === "timeline" && this.mode === "arrangement" &&
        generation === this.generation && !this.globallyPaused) {
        // Rebase late network/decode completion onto the ONE arrangement clock.
        // Never add each clip's private load duration to its start time: that
        // makes every stem drift by a different amount.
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

    // Wait until the clip's timeline position if it starts later.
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
    if (clip.loopEnabled) {
      source.start(scheduledTime, sourceOffset);
    } else {
      const remaining = sourceEnd - sourceOffset;

      if (remaining <= 0) {
        source.disconnect();
        return;
      }

      source.start(
        scheduledTime,
        sourceOffset,
        remaining,
      );
    }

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
    if (import.meta.env.DEV) {
      const activeStemSchedules = [...this.sourceSchedules].map(([activeClipId, schedule]) => {
        const activeClip = getClipState().clips[activeClipId];
        const activeBuffer = activeClip ? this.getClipBuffer(activeClip) : null;
        return {
          clipId: activeClipId,
          stem: activeClip?.stem,
          sectionId: activeClip?.sectionId,
          sampleRate: activeBuffer?.sampleRate ?? null,
          bufferFrames: activeBuffer?.length ?? null,
          scheduledContextTime: schedule.scheduledTime,
          sourceOffsetSeconds: schedule.sourceOffset,
          timelinePositionAtStart: schedule.timelinePositionAtStart,
          playbackRate: schedule.playbackRate,
          generation: schedule.generation,
        };
      });
      console.debug("[DubPad timing] Concurrent stem playback cohort", {
        audioContextSampleRate: getAudioContext().sampleRate,
        transportSampleRate: this.groupClock?.sampleRate ?? this.getTimelineSampleRate(),
        audioContextCurrentTime: getAudioContext().currentTime,
        activeStemCount: activeStemSchedules.length,
        activeStemSchedules,
        scheduledContextTimeSpreadMs: activeStemSchedules.length > 1
          ? (Math.max(...activeStemSchedules.map((item) => item.scheduledContextTime)) -
            Math.min(...activeStemSchedules.map((item) => item.scheduledContextTime))) * 1000
          : 0,
      });
    }
    this.syncTransport();

    source.onended = () => {
      source.disconnect();
      mixNode.disconnect();
      diagnosticAnalyser?.disconnect();
      diagnosticSilence?.disconnect();

      // Ignore callbacks from an earlier playback generation.
      if (generation !== this.generation ||
        !this.isCurrentClipGeneration(clip.id, clipGeneration)) return;

      if (this.sources.get(clip.id) === source) {
        this.sources.delete(clip.id);
        this.sourceMixNodes.delete(clip.id);
        this.sourceSchedules.delete(clip.id);
        this.localPlaybackClipIds.delete(clip.id);
        this.pausedLocalOffsets.delete(clip.id);
        this.activeClipIds.delete(clip.id);
        if (this.sources.size === 0 && this.mode === "arrangement" && this.hasNearFutureActiveClip()) {
          this.freezeGroupClock();
          this.waitingForAudio = true;
        }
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
      isPlaying: this.sources.size > 0 && !this.globallyPaused,
      isBuffering: this.mode === "arrangement" && this.activeClipIds.size > 0 && this.sources.size === 0 && !this.globallyPaused,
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
    });

    if (this.activeClipIds.size === 0) {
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

  private hasNearFutureActiveClip(): boolean {
    const position = this.getPosition();
    return [...this.activeClipIds].some((clipId) => {
      const clip = getClipState().clips[clipId];
      return clip?.active && clip.endTime > position && clip.startTime <= position + 3;
    });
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
    const clips = Object.values(getClipState().clips).filter((clip) =>
      clip.active && clip.sectionId === sectionId && this.activeClipIds.has(clip.id) &&
      !this.sources.has(clip.id)
    );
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
        const retryDelayMs = Math.min(15_000, 500 * 2 ** Math.min(attempts - 1, 5));
        this.sectionRetryAt.set(sectionId, performance.now() + retryDelayMs);
        if (this.sources.size === 0 && this.mode === "arrangement") {
          this.freezeGroupClock();
          this.waitingForAudio = true;
        }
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
      if (this.waitingForAudio && this.mode === "arrangement") {
        const heldPosition = this.getPosition();
        this.beginTimeline(heldPosition, sharedStartAt);
        sharedTimelinePosition = this.getPositionAtContextTime(sharedStartAt);
      }
      this.waitingForAudio = false;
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
    this.waitingForAudio = false;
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
    try {
      if (!this.getClipBuffer(clip)) await this.getClipBufferAsync(clip);
    } catch (error) {
      if (import.meta.env.DEV) console.error("[Audio timing] segment load failed", { clipId, error });
      if (this.pendingClipRequests.get(clipId) === requestId) this.pendingClipRequests.delete(clipId);
      return;
    }
    if (generation !== this.generation || this.pendingClipRequests.get(clipId) !== requestId) return;
    this.pendingClipRequests.delete(clipId);
    clip = getClipState().clips[clipId];
    if (!clip?.active || !this.getClipBuffer(clip)) return;

    const scheduleAt = context.currentTime + 0.03;
    const joinedSharedGroup = this.hasSharedGroupPeer(clipId);
    const joinedSameStemGroup = this.hasSameStemPeer(clipId);
    const joinedOtherStemGroup = this.hasOtherStemPeer(clipId);
    const buffer = this.getClipBuffer(clip);
    if (!buffer) return;
    const sourceRate = getProjectState().completedSections[clip.sectionId]?.sampleRate ?? buffer.sampleRate;
    const mappedSourceStart = mapSourceSampleRate(clip.sourceStartSample, sourceRate, buffer.sampleRate);
    const mappedSourceEnd = mapSourceSampleRate(clip.sourceEndSample, sourceRate, buffer.sampleRate);
    if (mappedSourceStart === null || mappedSourceEnd === null) return;
    const sourceStart = mappedSourceStart / buffer.sampleRate;
    const sourceEnd = Math.min(buffer.length, mappedSourceEnd) / buffer.sampleRate;
    let pausedOffset = joinedSharedGroup ? undefined : this.pausedLocalOffsets.get(clipId);
    // Replaying after the clip already reached its end starts from its source
    // beginning. A paused clip before the end retains its sample offset.
    if (pausedOffset !== undefined && pausedOffset >= sourceEnd) {
      pausedOffset = undefined;
      this.pausedLocalOffsets.delete(clipId);
    }

    const resumeTimelinePosition = pausedOffset === undefined
      ? clip.startTime
      : clip.startTime + (pausedOffset - sourceStart);
    if (this.mode === null) {
      this.mode = "clip";
      this.duration = this.getArrangementDuration();
      this.beginTimeline(resumeTimelinePosition, scheduleAt);
    } else if (this.duration === 0) {
      this.duration = this.getArrangementDuration();
    }

    this.activeClipIds.add(clipId);
    if (!joinedSharedGroup) this.localPlaybackClipIds.add(clipId);

    // Same-stem clip audition is a comparison workflow: restart every active
    // clip on that stem from its own source start at one shared AudioContext
    // timestamp. This makes transient alignment audible instead of comparing
    // unrelated click times or arrangement positions.
    if (joinedSameStemGroup && !joinedOtherStemGroup && this.mode === "clip") {
      this.synchronizedAuditionStem = clip.stem;
      const auditionClips = [...this.activeClipIds]
        .map((activeId) => getClipState().clips[activeId])
        .filter((activeClip): activeClip is AudioClip =>
          Boolean(activeClip?.active && activeClip.stem === clip.stem)
        );
      this.synchronizedAuditionClipIds = new Set(auditionClips.map((auditionClip) => auditionClip.id));
      const sharedStartAt = context.currentTime + 0.05;

      for (const auditionClip of auditionClips) {
        this.stopSource(auditionClip.id);
        this.localPlaybackClipIds.add(auditionClip.id);
        this.pausedLocalOffsets.delete(auditionClip.id);
      }

      this.beginTimeline(0, sharedStartAt);
      for (const auditionClip of auditionClips) {
        const auditionBuffer = this.getClipBuffer(auditionClip);
        if (!auditionBuffer) continue;
        const auditionSourceRate = getProjectState().completedSections[auditionClip.sectionId]?.sampleRate ??
          auditionBuffer.sampleRate;
        const auditionSourceStart = mapSourceSampleRate(
          auditionClip.sourceStartSample,
          auditionSourceRate,
          auditionBuffer.sampleRate,
        );
        if (auditionSourceStart === null) continue;
        this.scheduleClip(
          auditionClip,
          auditionClip.startTime,
          sharedStartAt,
          this.generation,
          "clip-local",
          auditionSourceStart / auditionBuffer.sampleRate,
        );
      }

      this.syncTransport();
      this.startClock();
      return;
    }

    const position = this.getPosition();
    const targetPosition = this.globallyPaused
      ? position
      : joinedSharedGroup
        ? this.getPositionAtContextTime(scheduleAt)
        : resumeTimelinePosition;
    // A looped stem that joins an already-playing group must stay on the
    // shared timeline even when the playhead is beyond this clip's first pass.
    // scheduleClip() wraps its mapped source offset into [sourceStart, sourceEnd),
    // so every stem reaches the same loop phase instead of restarting on its
    // own click time. Non-looping clips still replay locally after their end.
    // Once another stem is active, this clip must join the existing master
    // timeline. Never fall back to a per-clip clock just because its own
    // arrangement range is outside the current playhead; an out-of-range
    // non-looping clip simply has no source at this timeline position.
    const scheduleMode = joinedSharedGroup ? "timeline" : "clip-local";
    if (scheduleMode === "clip-local") this.localPlaybackClipIds.add(clipId);
    else this.localPlaybackClipIds.delete(clipId);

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
      pausedOffset,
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

    if (!this.hasSharedGroupPeer(clipId)) {
      const offset = this.getCurrentSourceOffset(clipId);
      const schedule = this.sourceSchedules.get(clipId);
      if (schedule && offset < schedule.sourceEnd) {
        this.pausedLocalOffsets.set(clipId, offset);
        this.localPlaybackClipIds.add(clipId);
      }
      else this.pausedLocalOffsets.delete(clipId);
    } else {
      // A stem in a live split group never keeps a private resume offset.
      this.pausedLocalOffsets.delete(clipId);
      this.localPlaybackClipIds.delete(clipId);
    }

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
      .filter(clip => clip.active);

    if (!clips.length) return;

    const requestStartedAtMs = performance.now();
    const requestGeneration = this.generation;
    const resumeStartedAtMs = performance.now();
    await resumeAudioContext();
    const resumeDurationMs = performance.now() - resumeStartedAtMs;
    if (requestGeneration !== this.generation) return;

    this.stop();
    this.localPlaybackClipIds.clear();
    this.synchronizedAuditionStem = null;
    this.synchronizedAuditionClipIds.clear();
    this.pausedLocalOffsets.clear();

    this.mode = "arrangement";
    this.duration = this.getArrangementDuration();

    if (fromTime >= this.duration) {
      fromTime = 0;
    }

    const playbackGeneration = this.generation;
    // Load every stem needed at the initial playhead BEFORE starting the
    // transport clock. This gives all four sources one shared future start.
    const initialWindowEnd = fromTime + 3;
    const initialClips = clips.filter((clip) =>
      clip.endTime > fromTime && clip.startTime <= initialWindowEnd
    );
    await Promise.all(initialClips.map(async (clip) => {
      try {
        await this.getClipBufferAsync(clip);
      } catch (error) {
        console.error("[Audio playback] Initial arrangement segment failed to load", {
          clipId: clip.id, stem: clip.stem, error,
        });
      }
    }));
    if (playbackGeneration !== this.generation || this.mode !== "arrangement") return;

    // Start the global clock only after initial stem buffers are ready.
    const initialStartAt = getAudioContext().currentTime + 0.05;
    this.beginTimeline(fromTime, initialStartAt);
    for (const clip of clips) this.activeClipIds.add(clip.id);

    const initialSectionIds = [...new Set(initialClips.map((clip) => clip.sectionId))];
    const firstAudibleSection = initialSectionIds.find((sectionId) => {
      const sectionClips = initialClips.filter((clip) => clip.sectionId === sectionId);
      return sectionClips.some((clip) => clip.startTime <= fromTime && clip.endTime > fromTime);
    }) ?? initialSectionIds[0];
    await Promise.all(initialSectionIds.map((sectionId) =>
      this.scheduleSection(
        sectionId,
        playbackGeneration,
        initialStartAt,
        sectionId === firstAudibleSection ? { requestStartedAtMs, resumeDurationMs } : undefined,
      )
    ));
    if (playbackGeneration !== this.generation || this.mode !== "arrangement") return;
    this.syncTransport();
    this.startClock();
  }

  pause() {
    if (this.mode === null || this.globallyPaused) return;

    const pausePosition = this.freezeGroupClock();
    this.globallyPaused = true;

    for (const clipId of this.localPlaybackClipIds) {
      if (!this.hasSharedGroupPeer(clipId)) {
        this.pausedLocalOffsets.set(clipId, this.getCurrentSourceOffset(clipId));
      } else {
        this.pausedLocalOffsets.delete(clipId);
        this.localPlaybackClipIds.delete(clipId);
      }
    }

    this.generation++;
    if (this.groupClock) this.groupClock.playbackGeneration = this.generation;
    this.cancelClock();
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
    this.waitingForAudio = false;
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
      for (const clipId of this.activeClipIds) {
        const clip = getClipState().clips[clipId];
        if (!clip?.active) {
          this.activeClipIds.delete(clipId);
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

    this.syncTransport();

    if (this.sources.size > 0 || this.mode === "arrangement") {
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
      updateTransport({ currentTime: nextPosition });
      return;
    }

    this.generation++;
    this.localPlaybackClipIds.clear();
    this.pausedLocalOffsets.clear();
    this.cancelClock();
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
    this.generation++;
    this.pendingClipRequests.clear();
    this.cancelClock();
    this.stopAllSources();
    this.localPlaybackClipIds.clear();
    this.synchronizedAuditionStem = null;
    this.synchronizedAuditionClipIds.clear();
    this.pausedLocalOffsets.clear();

    this.activeClipIds.clear();

    this.mode = null;
    this.groupClock = null;
    this.duration = 0;
    this.globallyPaused = false;
    this.waitingForAudio = false;
    this.sectionRetryAt.clear();
    this.sectionRetryCount.clear();

    resetTransport();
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