

import { useEffect, useState, useSyncExternalStore } from "react";

import type { AnalysisResult } from "../features/audio-analysis/analysisClient";
import type { BeatGrid } from "../features/audio-analysis/beatGrid";
import type {
  SeparationSection,
  StemName,
} from "../features/stem-separation/chunkEngine";
import type {
  SeparatedSection,
} from "../features/stem-separation/separationScheduler";

export type ProjectStatus =
  | "idle"
  | "imported"
  | "analyzing"
  | "ready"
  | "separating"
  | "complete"
  | "error";

export type MasterTimeline = {
  originSample: 0;
  sampleRate: number;
  bpm: number | null;
  meter: number;
  beatSamples: number[];
  downbeatSamples: number[];
  bars: Array<{
    number: number;
    startSample: number;
    endSample: number;
  }>;
};

export type BeatSnapMode = "off" | "beat" | "bar";
export type ArrangementSegmentSize = "1bar" | "2bars" | "4bars" | "beat";

export type BeatMarkerGrid = {
  sampleRate: number;
  bpm: number | null;
  beatSamples: number[];
  downbeatSamples: number[];
  engine: string;
  engineVersion: string;
  modelVersion: string | null;
  inputStem: string;
};

export type ProjectState = {
  file: File | null;
  audio: AudioBuffer | null;
  backendProjectId: string | null;
  serverSaveStatus: "idle" | "saving" | "saved" | "error";

  analysis: AnalysisResult | null;
  masterTimeline: MasterTimeline | null;
  beatMarkerGrid: BeatMarkerGrid | null;
  /** Manual marker adjustments remain separate from detector output. */
  timelineCorrections: Record<string, number>;
  beatSnapMode: BeatSnapMode;
  downbeatPhaseOffsetSamples: number;
  segmentSize: ArrangementSegmentSize;
  sections: SeparationSection[];

  completedSections: Record<string, SeparatedSection>;
  sectionProgress: Record<string, number>;
  sectionErrors: Record<string, string>;

  status: ProjectStatus;
  error: string | null;
};

const initialState: ProjectState = {
  file: null,
  audio: null,
  backendProjectId: null,
  serverSaveStatus: "idle",
  analysis: null,
  masterTimeline: null,
  beatMarkerGrid: null,
  timelineCorrections: {},
  beatSnapMode: "off",
  downbeatPhaseOffsetSamples: 0,
  segmentSize: "4bars",
  sections: [],
  completedSections: {},
  sectionProgress: {},
  sectionErrors: {},
  status: "idle",
  error: null,
};

let state: ProjectState = initialState;

type Listener = () => void;
const listeners = new Set<Listener>();

function emit() {
  listeners.forEach((listener) => listener());
}

function updateState(partial: Partial<ProjectState>) {
  state = { ...state, ...partial };
  emit();
}

export function getProjectState(): ProjectState {
  return state;
}

export function subscribeProject(listener: Listener) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

export function useProjectStore() {
  return useSyncExternalStore(
    subscribeProject,
    getProjectState,
    getProjectState,
  );
}

function shallowEqual(a: unknown, b: unknown) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  return aKeys.length === Object.keys(bRecord).length &&
    aKeys.every((key) => Object.is(aRecord[key], bRecord[key]));
}

/** Subscribe to a stable projection so unrelated progress events do not rerender a screen. */
export function useProjectStoreSelector<T>(selector: (value: ProjectState) => T): T {
  const [selected, setSelected] = useState(() => selector(state));
  useEffect(() => {
    const refresh = () => setSelected((previous) => {
      const next = selector(state);
      return shallowEqual(previous, next) ? previous : next;
    });
    refresh();
    return subscribeProject(refresh);
  }, [selector]);
  return selected;
}

// Import original audio.
export function setImportedAudio(file: File, audio: AudioBuffer | null = null) {
  state = {
    ...initialState,
    file,
    audio,
    status: "imported",
  };

  emit();
}

export function setBackendProjectId(backendProjectId: string | null) {
  if (typeof localStorage !== "undefined") {
    try {
      if (backendProjectId) localStorage.setItem("dubpad:last-server-project", backendProjectId);
      else localStorage.removeItem("dubpad:last-server-project");
    } catch { /* Server remains authoritative when browser storage is unavailable. */ }
  }
  updateState({ backendProjectId, serverSaveStatus: "idle" });
}

export function setServerSaveStatus(serverSaveStatus: ProjectState["serverSaveStatus"]) {
  updateState({ serverSaveStatus });
}

export function restoreProjectSnapshot(
  file: File,
  audio: AudioBuffer | null,
  saved: Omit<ProjectState, "file" | "audio" | "completedSections" | "sectionProgress" | "sectionErrors" | "error">,
  completedSections: SeparatedSection[],
) {
  const completedById = Object.fromEntries(completedSections.map((section) => [section.id, section]));
  state = {
    ...initialState,
    ...saved,
    file,
    audio,
    completedSections: completedById,
    sectionProgress: Object.fromEntries(saved.sections.map((section) => [section.id, completedById[section.id] ? 100 : 0])),
    sectionErrors: {},
    error: null,
  };
  emit();
}

// Analysis lifecycle.
export function setProjectStatus(status: ProjectStatus) {
  updateState({ status, error: null });
}

export function setAnalysisResult(analysis: AnalysisResult) {
  updateState({
    analysis,
    status: "ready",
    error: null,
  });
}

/** Apply browser detector output to the source-frame timeline without changing separation state. */
export function setClientAnalysisTimeline(
  analysis: AnalysisResult,
  sourceSampleRate: number,
  sourceFrameCount: number,
) {
  if (!Number.isSafeInteger(sourceSampleRate) || sourceSampleRate <= 0 ||
    !Number.isSafeInteger(sourceFrameCount) || sourceFrameCount <= 0 ||
    !Number.isFinite(analysis.duration) || analysis.duration <= 0 ||
    Math.abs(analysis.duration - sourceFrameCount / sourceSampleRate) > 1 / sourceSampleRate) {
    throw new Error("Client beat analysis has invalid source audio metadata.");
  }
  const toEventFrames = (events: number[], label: string) => {
    const frames: number[] = [];
    let previous = -1;
    for (const [index, seconds] of events.entries()) {
      const frame = Math.round(seconds * sourceSampleRate);
      if (!Number.isFinite(seconds) || seconds < 0 || !Number.isSafeInteger(frame) ||
        frame < 0 || frame >= sourceFrameCount || frame <= previous) {
        throw new Error(`Client ${label} event ${index} is outside or out of order on the source-frame timeline.`);
      }
      frames.push(frame);
      previous = frame;
    }
    return frames;
  };
  const beatSamples = toEventFrames(analysis.beats, "beat");
  const downbeatSamples = toEventFrames(analysis.downbeats, "downbeat");
  if (!downbeatSamples.length) throw new Error("Client whole-song downbeat analysis is required.");
  const toBoundaryFrame = (seconds: number) => {
    const frame = Math.round(seconds * sourceSampleRate);
    if (!Number.isFinite(seconds) || seconds < 0 || frame < 0 || frame > sourceFrameCount) {
      throw new Error("Client bar boundary is outside the original source-frame timeline.");
    }
    return frame;
  };
  const bars = analysis.bars
    .map((bar) => ({
      number: bar.number,
      startSample: toBoundaryFrame(bar.start),
      endSample: toBoundaryFrame(bar.end),
    }))
    .filter((bar) => bar.startSample < bar.endSample);

  updateState({
    analysis,
    masterTimeline: {
      originSample: 0,
      sampleRate: sourceSampleRate,
      bpm: analysis.bpm,
      meter: analysis.meter,
      beatSamples,
      downbeatSamples,
      bars,
    },
    beatMarkerGrid: {
      sampleRate: sourceSampleRate,
      bpm: analysis.bpm,
      beatSamples,
      downbeatSamples,
      engine: "@audio/beat + @audio/mir-downbeat",
      engineVersion: "client",
      modelVersion: null,
      inputStem: "mix",
    },
  });
}

/** Store the backend's authoritative Beat This grid without re-quantizing its source frames. */
export function setBackendAnalysisTimeline(grid: BeatGrid) {
  const { sampleRate, frames, durationSeconds } = grid.audio;
  const { analysis } = grid;
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
    !Number.isSafeInteger(frames) || frames <= 0 ||
    durationSeconds !== frames / sampleRate ||
    analysis.inputStem !== "drums" || analysis.downbeats.length === 0) {
    throw new Error("Backend drum analysis does not describe a complete source-frame timeline.");
  }

  const beatSamples = analysis.beats.map((event) => event.samplePosition);
  const downbeatSamples = analysis.downbeats.map((event) => event.samplePosition);
  const bars = analysis.downbeats.map((event, index) => ({
    number: index + 1,
    startSample: event.samplePosition,
    endSample: analysis.downbeats[index + 1]?.samplePosition ?? frames,
  })).filter((bar) => bar.startSample < bar.endSample);
  const analysisResult: AnalysisResult = {
    bpm: analysis.bpm ?? 0,
    beatConfidence: 0,
    downbeatConfidence: 0,
    meter: analysis.beatsPerBar,
    phase: analysis.downbeats[0].timeSeconds,
    beats: analysis.beats.map((event) => event.timeSeconds),
    onsets: [],
    downbeats: analysis.downbeats.map((event) => event.timeSeconds),
    bars: bars.map((bar) => ({
      number: bar.number,
      start: bar.startSample / sampleRate,
      end: bar.endSample / sampleRate,
      beats: analysis.beats
        .filter((beat) => beat.samplePosition >= bar.startSample && beat.samplePosition < bar.endSample)
        .map((beat) => beat.timeSeconds),
    })),
    duration: durationSeconds,
  };

  updateState({
    analysis: analysisResult,
    masterTimeline: {
      originSample: 0,
      sampleRate,
      bpm: analysis.bpm,
      meter: analysis.beatsPerBar,
      beatSamples,
      downbeatSamples,
      bars,
    },
    beatMarkerGrid: {
      sampleRate,
      bpm: analysis.bpm,
      beatSamples,
      downbeatSamples,
      engine: analysis.engine,
      engineVersion: analysis.engineVersion ?? "unknown",
      modelVersion: analysis.modelVersion,
      inputStem: analysis.inputStem,
    },
  });
}

export type TimelineMarkerKind = "beat" | "downbeat";

export function setTimelineMarkerPosition(
  kind: TimelineMarkerKind,
  detectedSample: number,
  correctedSample: number,
) {
  if (!Number.isSafeInteger(detectedSample) || !Number.isSafeInteger(correctedSample)) return;
  const key = `${kind}:${detectedSample}`;
  updateState({
    timelineCorrections: {
      ...state.timelineCorrections,
      [key]: correctedSample,
    },
  });
}

export function getTimelineMarkerSample(
  kind: TimelineMarkerKind,
  detectedSample: number,
) {
  return state.timelineCorrections[`${kind}:${detectedSample}`] ?? detectedSample;
}

export function setBeatSnapMode(beatSnapMode: BeatSnapMode) {
  updateState({ beatSnapMode });
}

export function setDownbeatPhaseOffsetSamples(downbeatPhaseOffsetSamples: number) {
  if (!Number.isSafeInteger(downbeatPhaseOffsetSamples)) return;
  updateState({ downbeatPhaseOffsetSamples });
}

export function setSegmentSizePreference(segmentSize: ArrangementSegmentSize) {
  updateState({ segmentSize });
}

/** Replace only the locally derived segmentation while retaining the shared beat grid. */
export function setArrangementSections(sections: SeparatedSection[], segmentSize: ArrangementSegmentSize) {
  const completedSections = Object.fromEntries(sections.map((section) => [section.id, section]));
  updateState({
    segmentSize,
    sections: sections.map((section) => ({
      id: section.id,
      index: section.index,
      startBar: section.startBar,
      endBar: section.endBar,
      startTime: section.startTime,
      endTime: section.endTime,
      startSample: section.startSample,
      endSample: section.endSample,
      processStartSample: section.startSample,
      processEndSample: section.endSample,
      trimStartSample: 0,
      trimEndSample: section.endSample - section.startSample,
      duration: section.endTime - section.startTime,
      chunkIds: [section.id],
      kind: section.kind ?? "bars",
    })),
    completedSections,
    sectionProgress: Object.fromEntries(sections.map((section) => [section.id, 100])),
    sectionErrors: {},
    status: "complete",
    error: null,
  });
}

/** Publish segment geometry as soon as the backend marks a segment READY. */
export function addServerSegment(section: SeparatedSection, segmentSize: ArrangementSegmentSize) {
  const metadata: SeparationSection = {
    id: section.id,
    index: section.index,
    startBar: section.startBar,
    endBar: section.endBar,
    startTime: section.startTime,
    endTime: section.endTime,
    startSample: section.startSample,
    endSample: section.endSample,
    processStartSample: section.startSample,
    processEndSample: section.endSample,
    trimStartSample: 0,
    trimEndSample: 0,
    duration: section.endTime - section.startTime,
    chunkIds: [section.id],
    kind: section.kind ?? "bars",
  };
  const sections = [...state.sections.filter((item) => item.id !== section.id), metadata].sort((a, b) => a.startSample - b.startSample);
  updateState({
    sections,
    completedSections: { ...state.completedSections, [section.id]: section },
    sectionProgress: { ...state.sectionProgress, [section.id]: 100 },
    segmentSize,
    status: "separating",
  });
}

// Separation plan.
export function setSeparationPlan(sections: SeparationSection[]) {
  const sectionProgress: Record<string, number> = {};

  for (const section of sections) {
    sectionProgress[section.id] = 0;
  }

  updateState({
    sections,
    completedSections: {},
    sectionProgress,
    sectionErrors: {},
    status: "separating",
    error: null,
  });
}

/** Publish the backend's durable sample schedule before chunks finish, so bars can show pending state. */
export function setBackendChunkSchedule(
  jobId: string,
  boundaries: Array<{ index: number; bar_number: number | null; start_sample: number; end_sample: number; sample_rate: number }>,
) {
  const sections: SeparationSection[] = boundaries.map((boundary) => {
    const id = `${jobId.replaceAll("-", "")}-${String(boundary.index).padStart(6, "0")}`;
    return {
      id,
      index: boundary.index,
      startBar: boundary.bar_number ?? 0,
      endBar: boundary.bar_number === null ? 0 : boundary.bar_number + 1,
      startTime: boundary.start_sample / boundary.sample_rate,
      endTime: boundary.end_sample / boundary.sample_rate,
      startSample: boundary.start_sample,
      endSample: boundary.end_sample,
      processStartSample: boundary.start_sample,
      processEndSample: boundary.end_sample,
      trimStartSample: 0,
      trimEndSample: 0,
      duration: (boundary.end_sample - boundary.start_sample) / boundary.sample_rate,
      chunkIds: [id],
      kind: boundary.bar_number === null ? "pickup" : "bars",
    };
  });
  const sectionProgress = Object.fromEntries(sections.map((section) => [section.id, state.completedSections[section.id] ? 100 : state.sectionProgress[section.id] ?? 0]));
  updateState({ sections, sectionProgress, status: "separating", error: null });
}

// Progress for the currently processing section.
export function setSectionProgress(
  sectionId: string,
  percentage: number,
) {
  updateState({
    sectionProgress: {
      ...state.sectionProgress,
      [sectionId]: Math.max(0, Math.min(100, percentage)),
    },
  });
}

// Publish completed audio immediately.
export function addSeparatedSection(section: SeparatedSection) {
  updateState({
    completedSections: {
      ...state.completedSections,
      [section.id]: section,
    },
    sectionProgress: {
      ...state.sectionProgress,
      [section.id]: 100,
    },
    sectionErrors: {
      ...state.sectionErrors,
      [section.id]: "",
    },
  });
}

/** Replace progressive processing sections with drums-grid arrangement sections. */
export function setMasterTimelineSections(
  analysis: AnalysisResult,
  sections: SeparationSection[],
  completedSections: SeparatedSection[],
) {
  const completedById = Object.fromEntries(
    completedSections.map((section) => [section.id, section]),
  );
  const sectionProgress = Object.fromEntries(
    sections.map((section) => [section.id, 100]),
  );
  const sampleRate = completedSections[0]?.sampleRate;
  if (!sampleRate) {
    throw new Error("Cannot establish a master timeline without a sample rate.");
  }

  const durationSample = Math.round(analysis.duration * sampleRate);
  const bars = analysis.bars.map((bar, index) => ({
    number: bar.number,
    startSample: Math.round(bar.start * sampleRate),
    endSample: Math.round((analysis.bars[index + 1]?.start ?? analysis.duration) * sampleRate),
  }));

  updateState({
    analysis,
    masterTimeline: {
      originSample: 0,
      sampleRate,
      bpm: analysis.bpm,
      meter: analysis.meter,
      beatSamples: analysis.beats.map((beat) => Math.round(beat * sampleRate)),
      downbeatSamples: analysis.downbeats.map((beat) => Math.round(beat * sampleRate)),
      bars: bars.map((bar) => ({
        ...bar,
        endSample: Math.min(durationSample, bar.endSample),
      })),
    },
    beatMarkerGrid: {
      sampleRate,
      bpm: analysis.bpm,
      beatSamples: analysis.beats.map((beat) => Math.round(beat * sampleRate)),
      downbeatSamples: analysis.downbeats.map((beat) => Math.round(beat * sampleRate)),
      engine: "browser-analysis",
      engineVersion: "local",
      modelVersion: null,
      inputStem: "drums",
    },
    sections,
    completedSections: completedById,
    sectionProgress,
    sectionErrors: {},
    error: null,
  });
}

// Individual section failure.
export function setSectionError(
  sectionId: string,
  message: string,
) {
  updateState({
    sectionErrors: {
      ...state.sectionErrors,
      [sectionId]: message,
    },
  });
}

export function setProjectError(message: string) {
  updateState({
    status: "error",
    error: message,
  });
}

// Called when every section has completed.
export function finishSeparation() {
  updateState({
    status: "complete",
  });
}

// Retrieve completed audio for one stem, ordered by timeline.
export function getCompletedStemSections(stem: StemName) {
  return Object.values(state.completedSections)
    .filter((section) => section.stems[stem]?.length)
    .sort((a, b) => a.startTime - b.startTime);
}

// Reset the project.
export function resetProject() {
  state = { ...initialState };
  emit();
}
