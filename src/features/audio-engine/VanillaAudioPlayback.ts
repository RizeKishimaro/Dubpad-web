import type { StemName } from "../stem-separation/chunkEngine";

/**
 * Playback-only data. The engine deliberately accepts snapshots instead of
 * importing React, project stores, clip stores, or transport stores.
 */
export type PlaybackClip = Readonly<{
  id: string;
  stem: StemName;
  sectionId: string;
  sourceStartSample: number;
  sourceEndSample: number;
  startTime: number;
  endTime: number;
  active: boolean;
  loopEnabled?: boolean;
}>;

export type PlaybackEvent = Readonly<{
  type: "play" | "pause" | "seek" | "stop" | "ended" | "position";
  position: number;
  duration: number;
  playing: boolean;
}>;

type LoadedSection = Map<StemName, AudioBuffer>;

const STEMS: readonly StemName[] = ["drums", "bass", "other", "vocals"];
const SCHEDULING_LEAD_SECONDS = 0.025;

/**
 * Vanilla Web Audio playback engine.
 *
 * All audible starts are scheduled against one AudioContext clock. The
 * animation frame is only a UI notification mechanism; it never schedules
 * or advances audio.
 */
export class VanillaAudioPlayback {
  private readonly context: AudioContext;
  private readonly masterGain: GainNode;
  private readonly sections = new Map<string, LoadedSection>();
  private clips: readonly PlaybackClip[] = [];
  private sources = new Map<string, AudioBufferSourceNode>();
  private gains = new Map<string, GainNode>();
  private listeners = new Set<(event: PlaybackEvent) => void>();
  private animationFrame = 0;
  private anchorContextTime = 0;
  private anchorTimelineTime = 0;
  private position = 0;
  private duration = 0;
  private playing = false;
  private playGeneration = 0;
  private disposed = false;
  private muted = new Set<StemName>();
  private soloed = new Set<StemName>();

  constructor(context: AudioContext = new AudioContext()) {
    this.context = context;
    this.masterGain = context.createGain();
    this.masterGain.connect(context.destination);
  }

  get audioContext(): AudioContext {
    return this.context;
  }

  get currentTime(): number {
    return this.readPosition();
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  subscribe(listener: (event: PlaybackEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  loadSection(sectionId: string, buffers: Partial<Record<StemName, AudioBuffer>>): void {
    this.assertAlive();
    if (!sectionId) throw new Error("A section ID is required.");

    const section: LoadedSection = new Map();
    for (const stem of STEMS) {
      const buffer = buffers[stem];
      if (!buffer) continue;
      if (buffer.length <= 0 || buffer.numberOfChannels <= 0 || buffer.sampleRate <= 0) {
        throw new Error(`Invalid ${stem} buffer for section ${sectionId}.`);
      }
      section.set(stem, buffer);
    }
    this.sections.set(sectionId, section);
  }

  unloadSection(sectionId: string): void {
    if (this.playing && this.clips.some((clip) => clip.sectionId === sectionId && clip.active)) {
      throw new Error("Cannot unload a section while its clips are in the arrangement.");
    }
    this.sections.delete(sectionId);
  }

  setArrangement(clips: readonly PlaybackClip[]): void {
    this.assertAlive();
    const ids = new Set<string>();
    for (const clip of clips) {
      if (!clip.id || ids.has(clip.id)) throw new Error("Arrangement clip IDs must be unique and non-empty.");
      ids.add(clip.id);
      if (!Number.isFinite(clip.startTime) || !Number.isFinite(clip.endTime) ||
        clip.startTime < 0 || clip.endTime <= clip.startTime) {
        throw new Error(`Clip ${clip.id} has an invalid timeline range.`);
      }
      if (!Number.isSafeInteger(clip.sourceStartSample) ||
        !Number.isSafeInteger(clip.sourceEndSample) ||
        clip.sourceStartSample < 0 || clip.sourceEndSample <= clip.sourceStartSample) {
        throw new Error(`Clip ${clip.id} has an invalid source-frame range.`);
      }
      const buffer = this.sections.get(clip.sectionId)?.get(clip.stem);
      if (clip.active && !buffer) {
        throw new Error(`Missing ${clip.stem} audio for section ${clip.sectionId}.`);
      }
      if (buffer && clip.sourceEndSample > buffer.length) {
        throw new Error(`Clip ${clip.id} source range exceeds its decoded buffer.`);
      }
      if (buffer) {
        const sourceDuration = (clip.sourceEndSample - clip.sourceStartSample) / buffer.sampleRate;
        const timelineDuration = clip.endTime - clip.startTime;
        if (Math.abs(sourceDuration - timelineDuration) > 1 / buffer.sampleRate) {
          throw new Error(`Clip ${clip.id} source and timeline durations differ by more than one frame.`);
        }
      }
    }

    const wasPlaying = this.playing;
    const position = this.readPosition();
    this.stopSources();
    this.clips = clips.map((clip) => ({ ...clip }));
    this.duration = this.clips.reduce((end, clip) => clip.active ? Math.max(end, clip.endTime) : end, 0);
    this.position = Math.min(position, this.duration);
    if (wasPlaying) void this.play(this.position);
  }

  setMuted(stem: StemName, muted: boolean): void {
    if (muted) this.muted.add(stem);
    else this.muted.delete(stem);
    this.refreshGains();
  }

  setSolo(stem: StemName, solo: boolean): void {
    if (solo) this.soloed.add(stem);
    else this.soloed.delete(stem);
    this.refreshGains();
  }

  clearSolo(): void {
    this.soloed.clear();
    this.refreshGains();
  }

  async play(fromSeconds = this.position): Promise<void> {
    this.assertAlive();
    if (!Number.isFinite(fromSeconds)) throw new Error("Playback position must be finite.");
    const generation = ++this.playGeneration;
    await this.context.resume();
    if (generation !== this.playGeneration || this.disposed) return;
    this.stopSources();
    this.position = Math.max(0, Math.min(fromSeconds, this.duration));
    if (this.position >= this.duration || !this.clips.some((clip) => clip.active && clip.endTime > this.position)) {
      this.emit("ended");
      return;
    }

    const startAt = this.context.currentTime + SCHEDULING_LEAD_SECONDS;
    this.anchorContextTime = startAt;
    this.anchorTimelineTime = this.position;
    this.playing = true;

    for (const clip of this.clips) {
      if (!clip.active || clip.endTime <= this.position) continue;
      const buffer = this.sections.get(clip.sectionId)?.get(clip.stem);
      if (!buffer) throw new Error(`Audio buffer disappeared for clip ${clip.id}.`);

      const timelineOffset = Math.max(0, this.position - clip.startTime);
      const sourceOffsetFrames = clip.sourceStartSample +
        Math.round(timelineOffset * buffer.sampleRate);
      const sourceEndFrames = clip.sourceEndSample;
      if (sourceOffsetFrames >= sourceEndFrames) continue;

      const source = this.context.createBufferSource();
      const gain = this.context.createGain();
      source.buffer = buffer;
      source.loop = Boolean(clip.loopEnabled);
      if (source.loop) {
        source.loopStart = clip.sourceStartSample / buffer.sampleRate;
        source.loopEnd = clip.sourceEndSample / buffer.sampleRate;
      }
      source.connect(gain);
      gain.connect(this.masterGain);
      gain.gain.setValueAtTime(this.isStemAudible(clip.stem) ? 1 : 0, startAt);

      const when = startAt + Math.max(0, clip.startTime - this.position);
      const offsetFrames = clip.startTime < this.position ? sourceOffsetFrames : clip.sourceStartSample;
      const offsetSeconds = offsetFrames / buffer.sampleRate;
      const durationSeconds = (sourceEndFrames - offsetFrames) / buffer.sampleRate;

      source.onended = () => {
        if (this.sources.get(clip.id) !== source) return;
        this.sources.delete(clip.id);
        this.gains.delete(clip.id);
      };
      this.sources.set(clip.id, source);
      this.gains.set(clip.id, gain);
      if (clip.loopEnabled) source.start(when, offsetSeconds);
      else source.start(when, offsetSeconds, durationSeconds);
    }

    this.startPositionNotifications();
    this.emit("play");
  }

  pause(): void {
    this.playGeneration++;
    if (!this.playing) return;
    this.position = this.readPosition();
    this.playing = false;
    this.cancelPositionNotifications();
    this.stopSources();
    this.emit("pause");
  }

  async resume(): Promise<void> {
    if (this.playing) return;
    await this.play(this.position);
  }

  seek(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    const shouldResume = this.playing;
    this.position = Math.max(0, Math.min(seconds, this.duration));
    if (shouldResume) void this.play(this.position);
    else this.emit("seek");
  }

  stop(): void {
    this.playGeneration++;
    this.playing = false;
    this.position = 0;
    this.cancelPositionNotifications();
    this.stopSources();
    this.emit("stop");
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.masterGain.disconnect();
    this.sections.clear();
    this.clips = [];
    this.listeners.clear();
    this.disposed = true;
  }

  private readPosition(): number {
    if (!this.playing) return this.position;
    const elapsed = Math.max(0, this.context.currentTime - this.anchorContextTime);
    return Math.min(this.duration, this.anchorTimelineTime + elapsed);
  }

  private isStemAudible(stem: StemName): boolean {
    if (this.muted.has(stem)) return false;
    return this.soloed.size === 0 || this.soloed.has(stem);
  }

  private refreshGains(): void {
    const now = this.context.currentTime;
    for (const [clipId, gain] of this.gains) {
      const clip = this.clips.find((item) => item.id === clipId);
      if (!clip) continue;
      gain.gain.setTargetAtTime(this.isStemAudible(clip.stem) ? 1 : 0, now, 0.005);
    }
  }

  private stopSources(): void {
    for (const source of this.sources.values()) {
      source.onended = null;
      try { source.stop(); } catch { /* A source may already have ended. */ }
      source.disconnect();
    }
    for (const gain of this.gains.values()) gain.disconnect();
    this.sources.clear();
    this.gains.clear();
  }

  private startPositionNotifications(): void {
    this.cancelPositionNotifications();
    const tick = () => {
      if (!this.playing) return;
      this.position = this.readPosition();
      this.emit("position");
      if (this.position >= this.duration) {
        this.playing = false;
        this.stopSources();
        this.emit("ended");
        return;
      }
      this.animationFrame = requestAnimationFrame(tick);
    };
    this.animationFrame = requestAnimationFrame(tick);
  }

  private cancelPositionNotifications(): void {
    if (this.animationFrame) cancelAnimationFrame(this.animationFrame);
    this.animationFrame = 0;
  }

  private emit(type: PlaybackEvent["type"]): void {
    const event: PlaybackEvent = {
      type,
      position: this.readPosition(),
      duration: this.duration,
      playing: this.playing,
    };
    for (const listener of this.listeners) listener(event);
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error("Playback engine has been disposed.");
  }
}
