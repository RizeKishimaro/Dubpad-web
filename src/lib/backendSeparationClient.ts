import { API_BASE_URL } from "./api";
import type { BeatGrid } from "../features/audio-analysis/beatGrid";
import type { AnalysisResult } from "../features/audio-analysis/analysisClient";
import { audioEngine } from "../features/audio-engine/AudioEngine";
import type { SeparationSection, StemName } from "../features/stem-separation/chunkEngine";
import type { SeparatedSection } from "../features/stem-separation/separationScheduler";
import { assembleMasterTimelineSections } from "../features/stem-separation/separationPlan";
import { getClipState, registerSectionClips, resetClips, setClipLoop } from "../stores/clip.store";
import { restoreClipSnapshot, type AudioClip } from "../stores/clip.store";
import {
  getProjectState,
  addSeparatedSection,
  setBackendProjectId,
  setClientAnalysisTimeline,
  setBackendAnalysisTimeline,
  setArrangementSections,
  setProjectError,
  setProjectStatus,
  setSegmentSizePreference,
  restoreProjectSnapshot,
  type ProjectState,
} from "../stores/project.store";

const BACKEND_API_BASE = API_BASE_URL;
const STEM_NAMES = ["drums", "bass", "other", "vocals"] as const;
export type ArrangementSegmentSize = "1bar" | "2bars" | "4bars" | "beat";

export type BackendJob = {
  id: string;
  project_id: string;
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  progress: number;
  error_message: string | null;
  result_metadata: {
    projectId?: string;
    analysisUrl?: string;
    stems?: Partial<Record<StemName, {
      url?: string;
      sampleRate?: number;
      channels?: number;
      frames?: number;
      sourceSampleStart?: number;
      sourceSampleEnd?: number;
      durationSeconds?: number;
      fileSizeBytes?: number;
    }>>;
  };
};

type ProjectStem = {
  name: StemName;
  audioUrl: string;
  sampleRate: number;
  channels: number;
  frames: number;
  sourceSampleStart: number;
  sourceSampleEnd: number;
  durationSeconds: number;
  fileSizeBytes: number;
};

type BackendProjectDetails = {
  project: { id: string; name: string };
  project_state: Partial<ProjectState> & { clips?: AudioClip[] | Record<string, AudioClip> };
  jobs: BackendJob[];
  audio_assets: Array<{ original_filename: string; content_type: string }>;
  stems: ProjectStem[];
};

/** Restore the last server project by ID and load its persisted full stems. */
export async function restoreLastServerProject(signal?: AbortSignal): Promise<boolean> {
  let projectId: string | null;
  try { projectId = localStorage.getItem("dubpad:last-server-project"); } catch { return false; }
  if (!projectId) return false;
  const response = await fetch(apiUrl(`projects/${encodeURIComponent(projectId)}`), { signal });
  if (response.status === 410) {
    try { localStorage.removeItem("dubpad:last-server-project"); } catch { /* ignore */ }
    return false;
  }
  const details = await responseJson<BackendProjectDetails>(response, "Could not restore server project");
  if (details.project.id !== projectId) throw new Error("Server returned a different project ID.");
  for (const stem of details.stems) {
    if (stem.sourceSampleStart !== 0 || stem.sourceSampleEnd !== stem.frames) {
      throw new Error(`Restored ${stem.name} stem has an invalid full-track source-frame range.`);
    }
  }
  const saved = details.project_state ?? {};
  const fileInfo = details.audio_assets[0];
  const placeholder = new File([], fileInfo?.original_filename ?? details.project.name, { type: fileInfo?.content_type ?? "audio/wav" });
  restoreProjectSnapshot(placeholder, null, {
    backendProjectId: projectId,
    serverSaveStatus: "saved",
    analysis: saved.analysis ?? null,
    masterTimeline: saved.masterTimeline ?? null,
    beatMarkerGrid: saved.beatMarkerGrid ?? null,
    timelineCorrections: saved.timelineCorrections ?? {},
    beatSnapMode: saved.beatSnapMode ?? "off",
    downbeatPhaseOffsetSamples: saved.downbeatPhaseOffsetSamples ?? 0,
    segmentSize: saved.segmentSize ?? "4bars",
    sections: saved.sections ?? [],
    status: "imported",
  }, []);
  const clips = saved.clips;
  if (clips) restoreClipSnapshot(Array.isArray(clips) ? Object.fromEntries(clips.map((clip) => [clip.id, clip])) : clips);
  const latest = details.jobs.find((job) => job.status === "SUCCEEDED") ?? details.jobs[0];
  if (latest) await recoverBackendJob(latest.id, signal);
  return true;
}

export type BackendStemMetadata = {
  name?: string;
  url?: string;
  sample_rate?: number;
  channels?: number;
  frame_count?: number;
  source_sample_start?: number;
  source_sample_end?: number;
  duration_seconds?: number;
  audio_format?: string;
  file_size_bytes?: number;
};

type BackendEvent = {
  event?: string;
  stage?: string;
  status?: string;
  progress?: number;
  message?: string;
  job_id?: string;
  stem?: string;
  stem_metadata?: BackendStemMetadata;
};

export type BackendSeparationCallbacks = {
  onProgress?: (event: BackendEvent) => void;
  onStemCompleted?: (stem: StemName, metadata?: BackendStemMetadata) => void;
  onComplete?: () => void;
  onError?: (error: Error) => void;
};

function apiUrl(path: string) {
  const origin = typeof window === "undefined" ? "http://localhost" : window.location.origin;
  const base = BACKEND_API_BASE.startsWith("http") ? BACKEND_API_BASE : `${origin}${BACKEND_API_BASE}`;
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith("/")) return new URL(path, new URL(base).origin).toString();
  return new URL(path.replace(/^\/+/, ""), `${base.replace(/\/$/, "")}/`).toString();
}

async function responseJson<T>(response: Response, message: string): Promise<T> {
  if (!response.ok) throw new Error(`${message} (${response.status}): ${await response.text()}`);
  return response.json() as Promise<T>;
}

export function decodeStemWav(bytes: ArrayBuffer, expected: Pick<ProjectStem, "name" | "sampleRate" | "channels" | "frames">): Float32Array[] {
  const view = new DataView(bytes);
  const fourcc = (offset: number) => String.fromCharCode(
    view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3),
  );
  if (view.byteLength < 44 || fourcc(0) !== "RIFF" || fourcc(8) !== "WAVE") {
    throw new Error(`${expected.name} stem is not a valid RIFF/WAVE file.`);
  }

  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let blockAlign = 0;
  let dataOffset = -1;
  let dataBytes = 0;
  for (let offset = 12; offset + 8 <= view.byteLength;) {
    const id = fourcc(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (body + size > view.byteLength) throw new Error(`${expected.name} WAV data is truncated.`);
    if (id === "fmt ") {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      blockAlign = view.getUint16(body + 12, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === "data") {
      dataOffset = body;
      dataBytes = size;
    }
    offset = body + size + (size & 1);
  }

  const bytesPerSample = bitsPerSample / 8;
  const supportedPcm = format === 1 && [8, 16, 24, 32].includes(bitsPerSample);
  const supportedFloat = format === 3 && bitsPerSample === 32;
  if ((!supportedPcm && !supportedFloat) || sampleRate !== expected.sampleRate ||
    channels !== expected.channels || channels < 1 || blockAlign !== channels * bytesPerSample ||
    dataOffset < 0 || dataBytes !== expected.frames * blockAlign ||
    dataOffset + dataBytes !== view.byteLength) {
    throw new Error(`${expected.name} WAV format or source frame metadata does not match the project manifest.`);
  }

  const output = Array.from({ length: channels }, () => new Float32Array(expected.frames));
  for (let frame = 0; frame < expected.frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      const position = dataOffset + frame * blockAlign + channel * bytesPerSample;
      let sample: number;
      if (supportedFloat) sample = view.getFloat32(position, true);
      else if (bitsPerSample === 8) sample = (view.getUint8(position) - 128) / 128;
      else if (bitsPerSample === 16) sample = view.getInt16(position, true) / 32768;
      else if (bitsPerSample === 24) {
        let value = view.getUint8(position) | (view.getUint8(position + 1) << 8) | (view.getUint8(position + 2) << 16);
        if (value & 0x800000) value |= 0xff000000;
        sample = value / 8_388_608;
      } else sample = view.getInt32(position, true) / 2_147_483_648;
      if (!Number.isFinite(sample)) {
        throw new Error(`${expected.name} WAV contains a non-finite sample.`);
      }
      output[channel][frame] = sample;
    }
  }
  return output;
}

export function buildSectionSchedule(
  jobId: string,
  sampleRate: number,
  frames: number,
  beatSamples: number[],
  downbeatSamples: number[],
  segmentSize: ArrangementSegmentSize = "4bars",
  beatsPerBar = 4,
): SeparationSection[] {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(frames) || frames <= 0 ||
    !Number.isInteger(beatsPerBar) || beatsPerBar <= 0) {
    throw new Error("Invalid source timeline for section generation.");
  }
  // Arrangement construction is gated on the completed whole-song drum grid.
  // A missing downbeat sequence is not repaired from a guessed BPM or chunk timing.
  if (downbeatSamples.length === 0) {
    throw new Error("Whole-song drum downbeat analysis must complete before sectioning stems.");
  }
  if (segmentSize === "beat" && beatSamples.length === 0) {
    throw new Error("Whole-song drum beat analysis must complete before beat sectioning stems.");
  }
  const sourceBoundaries = segmentSize === "beat"
    ? beatSamples
    : completeMissingDownbeats(beatSamples, downbeatSamples, beatsPerBar);
  for (const sample of sourceBoundaries) {
    if (!Number.isSafeInteger(sample) || sample < 0 || sample > frames) {
      throw new Error("Musical marker is outside the source frame timeline.");
    }
  }
  const markers = sourceBoundaries
    .filter((sample) => sample < frames)
    .slice()
    .sort((a, b) => a - b)
    .filter((sample, index, all) => index === 0 || sample !== all[index - 1]);
  const groupSize = segmentSize === "beat" ? 1 : Number(segmentSize[0]);
  const ranges: Array<{ start: number; end: number; startBar: number; endBar: number; kind: SeparationSection["kind"] }> = [];
  if (!markers.length) {
    ranges.push({ start: 0, end: frames, startBar: 0, endBar: 0, kind: "bars" });
  } else {
    if (markers[0] > 0) ranges.push({ start: 0, end: markers[0], startBar: 0, endBar: 0, kind: "pickup" });
    for (let index = 0; index < markers.length; index++) {
      ranges.push({
        start: markers[index],
        end: markers[index + 1] ?? frames,
        startBar: segmentSize === "beat" ? Math.floor(index / beatsPerBar) + 1 : index + 1,
        endBar: segmentSize === "beat" ? Math.floor(index / beatsPerBar) + 1 : index + 1,
        kind: "bars",
      });
    }
  }

  const grouped: typeof ranges = [];
  for (let index = 0; index < ranges.length;) {
    const first = ranges[index];
    if (first.kind === "pickup") {
      grouped.push(first);
      index++;
      continue;
    }
    const selected = ranges.slice(index, index + groupSize);
    grouped.push({
      start: selected[0].start,
      end: selected[selected.length - 1].end,
      startBar: selected[0].startBar,
      endBar: selected[selected.length - 1].endBar,
      kind: "bars",
    });
    index += selected.length;
  }

  return grouped.map((range, index) => {
    const id = `${jobId.replaceAll("-", "")}-${segmentSize}-${String(index).padStart(6, "0")}`;
    return {
      id,
      index,
      startBar: range.startBar,
      endBar: range.endBar,
      startTime: range.start / sampleRate,
      endTime: range.end / sampleRate,
      startSample: range.start,
      endSample: range.end,
      processStartSample: range.start,
      processEndSample: range.end,
      trimStartSample: 0,
      trimEndSample: range.end - range.start,
      duration: (range.end - range.start) / sampleRate,
      chunkIds: [`${id}:local`],
      kind: range.kind,
    };
  });
}

/**
 * Keep detected downbeats authoritative. If a downbeat is absent but the
 * detector supplied a complete beat sequence between two detected downbeats,
 * recover the missing bar starts from those integer beat frames. Incomplete
 * or irregular beat sequences are left as-is rather than guessed from BPM.
 */
function completeMissingDownbeats(beatSamples: number[], downbeatSamples: number[], beatsPerBar: number) {
  const downbeats = [...new Set(downbeatSamples)].sort((a, b) => a - b);
  if (downbeats.length < 2) return downbeats;
  const beats = [...new Set(beatSamples)].sort((a, b) => a - b);
  const recovered: number[] = [];
  for (let index = 0; index < downbeats.length - 1; index++) {
    const start = downbeats[index];
    const end = downbeats[index + 1];
    const between = beats.filter((sample) => sample > start && sample < end);
    if (between.length < beatsPerBar * 2 - 1 || (between.length + 1) % beatsPerBar !== 0) continue;
    for (let beatIndex = beatsPerBar - 1; beatIndex < between.length; beatIndex += beatsPerBar) {
      recovered.push(between[beatIndex]);
    }
  }
  return [...new Set([...downbeats, ...recovered])].sort((a, b) => a - b);
}

/** Convert browser analysis timestamps to one validated integer source-frame grid. */
export function buildSectionsFromClientAnalysis(
  jobId: string,
  analysis: AnalysisResult,
  sampleRate: number,
  frames: number,
  stems: Record<StemName, Float32Array[]>,
  segmentSize: ArrangementSegmentSize = "4bars",
): SeparatedSection[] {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
    !Number.isSafeInteger(frames) || frames <= 0 ||
    !Number.isFinite(analysis.duration) || Math.abs(analysis.duration - frames / sampleRate) > 1 / sampleRate ||
    !Number.isInteger(analysis.meter) || analysis.meter < 2 || analysis.meter > 7) {
    throw new Error("Browser beat analysis does not match the original source audio timeline.");
  }
  const toFrames = (events: number[], label: string) => {
    const result: number[] = [];
    let previous = -1;
    for (const [index, seconds] of events.entries()) {
      const frame = Math.round(seconds * sampleRate);
      if (!Number.isFinite(seconds) || seconds < 0 || frame < 0 || frame >= frames ||
        !Number.isSafeInteger(frame) || frame <= previous) {
        throw new Error(`Browser ${label} event ${index} is not a strictly increasing source-frame timestamp.`);
      }
      result.push(frame);
      previous = frame;
    }
    return result;
  };
  const beatSamples = toFrames(analysis.beats, "beat");
  const downbeatSamples = toFrames(analysis.downbeats, "downbeat");
  if (!downbeatSamples.length) throw new Error("Browser whole-song downbeat analysis is required before stem sectioning.");
  for (const name of STEM_NAMES) {
    if (!stems[name].length || stems[name].length > 2 ||
      stems[name].some((channel) => channel.length !== frames)) {
      throw new Error(`${name} stem does not match the shared original source frame range.`);
    }
  }
  const schedule = buildSectionSchedule(jobId, sampleRate, frames, beatSamples, downbeatSamples, segmentSize, analysis.meter);
  return schedule.map((section) => ({
    ...section,
    sampleRate,
    stems: Object.fromEntries(STEM_NAMES.map((name) => [
      name,
      stems[name].map((channel) => channel.slice(section.startSample, section.endSample)),
    ])) as Record<StemName, Float32Array[]>,
  }));
}

/** Slice the backend's full-length stems only after browser-side analysis is complete. */
export function segmentLoadedStemsAtDownbeats(
  analysis: AnalysisResult,
  sampleRate: number,
  frameCount: number,
): SeparatedSection[] {
  const fullSong = Object.values(getProjectState().completedSections).find((section) =>
    section.startSample === 0 && section.endSample === frameCount && section.sampleRate === sampleRate);
  if (!fullSong) throw new Error("Complete backend stems are not registered on the original source timeline.");
  const sections = buildSectionsFromClientAnalysis(
    fullSong.id, analysis, sampleRate, frameCount, fullSong.stems, getProjectState().segmentSize,
  );
  audioEngine.stop();
  audioEngine.clearPreparedBuffers();
  resetClips();
  setArrangementSections(sections, getProjectState().segmentSize);
  for (const section of sections) {
    audioEngine.prepareSection(section);
    registerSectionClips(section);
  }
  return sections;
}

export function buildSectionsFromBeatGrid(
  jobId: string,
  grid: BeatGrid,
  stems: Record<StemName, Float32Array[]>,
  segmentSize: ArrangementSegmentSize = "4bars",
): SeparatedSection[] {
  const { sampleRate, frames, channels, durationSeconds } = grid.audio;
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(frames) || frames <= 0 ||
    !Number.isSafeInteger(channels) || channels < 1 || durationSeconds !== frames / sampleRate) {
    throw new Error("Beat grid has invalid source audio metadata.");
  }
  if (!grid.analysis.downbeats.length) {
    throw new Error("Whole-song drum downbeat analysis is incomplete; arrangement clips cannot be published.");
  }
  for (const name of STEM_NAMES) {
    if (stems[name].length !== channels || stems[name].some((channel) => channel.length !== frames)) {
      throw new Error(`${name} stem does not match the shared source sample timeline.`);
    }
  }

  for (const event of [...grid.analysis.beats, ...grid.analysis.downbeats]) {
    if (!Number.isSafeInteger(event.samplePosition) || event.samplePosition < 0 || event.samplePosition >= frames ||
      !Number.isFinite(event.timeSeconds) || Math.round(event.timeSeconds * sampleRate) !== event.samplePosition) {
      throw new Error("Beat grid contains a timestamp that does not map to the original frame timeline.");
    }
  }
  const schedule = buildSectionSchedule(jobId, sampleRate, frames,
    grid.analysis.beats.map((beat) => beat.samplePosition),
    grid.analysis.downbeats.map((beat) => beat.samplePosition), segmentSize, grid.analysis.beatsPerBar);
  return schedule.map((section) => {
    return {
      ...section,
      sampleRate,
      stems: Object.fromEntries(STEM_NAMES.map((name) => [name, stems[name].map((channel) => channel.slice(section.startSample, section.endSample))])) as Record<StemName, Float32Array[]>,
    };
  });
}

/** Re-segment already loaded PCM locally; this performs no network requests. */
export function regroupSectionsFromTimeline(
  sections: SeparatedSection[],
  sampleRate: number,
  beatSamples: number[],
  downbeatSamples: number[],
  beatsPerBar: number,
  segmentSize: ArrangementSegmentSize,
): SeparatedSection[] {
  const ordered = sections.slice().sort((left, right) => left.startSample - right.startSample);
  const frames = ordered.at(-1)?.endSample ?? 0;
  if (!ordered.length || !Number.isSafeInteger(sampleRate) || sampleRate <= 0 || frames <= 0) {
    throw new Error("No complete local stem audio is available to re-segment.");
  }
  const schedule = buildSectionSchedule("local", sampleRate, frames, beatSamples, downbeatSamples, segmentSize, beatsPerBar);
  const targets = schedule.map((section) => ({ ...section, sampleRate, stems: {} as SeparatedSection["stems"] }));
  const assembled = assembleMasterTimelineSections(ordered, targets, sampleRate);
  return assembled.map((section, index) => ({ ...section, kind: schedule[index].kind }));
}

/** Apply a segment-size change to the current arrangement without downloading stems again. */
export async function changeArrangementSegmentSize(segmentSize: ArrangementSegmentSize, force = false) {
  const project = getProjectState();
  if (!force && project.segmentSize === segmentSize) return;
  const sections = Object.values(project.completedSections);
  if (!sections.length || !project.masterTimeline) {
    setSegmentSizePreference(segmentSize);
    return;
  }
  try {
    const previousActiveClips = Object.values(getClipState().clips).filter((clip) => clip.active);
    const regrouped = regroupSectionsFromTimeline(
      sections,
      project.masterTimeline.sampleRate,
      project.masterTimeline.beatSamples,
      project.masterTimeline.downbeatSamples,
      project.masterTimeline.meter,
      segmentSize,
    );
    audioEngine.stop();
    audioEngine.clearPreparedBuffers();
    resetClips();
    setArrangementSections(regrouped, segmentSize);
    for (const section of regrouped) {
      audioEngine.prepareSection(section);
      registerSectionClips(section);
      for (const stem of STEM_NAMES) {
        const previousClip = previousActiveClips
          .filter((clip) => clip.stem === stem && clip.startTime < section.endTime && clip.endTime > section.startTime)
          .sort((left, right) => Math.abs(left.startTime - section.startTime) - Math.abs(right.startTime - section.startTime))[0];
        if (previousClip && !previousClip.loopEnabled) setClipLoop(`${stem}:${section.id}`, false);
      }
    }
  } catch (error) {
    setProjectError(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export async function fetchSuccessfulJobAudio(
  job: BackendJob,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ sections: SeparatedSection[] }> {
  if (job.status !== "SUCCEEDED") throw new Error(`Separation job is ${job.status.toLowerCase()}.`);
  const projectId = job.result_metadata?.projectId;
  if (!projectId || projectId !== job.project_id) {
    throw new Error("Successful job metadata is missing its matching project ID.");
  }
  const descriptors = STEM_NAMES.map((name) => {
    const stem = job.result_metadata.stems?.[name];
    if (!stem || typeof stem.url !== "string" || !stem.url ||
      typeof stem.sampleRate !== "number" || !Number.isSafeInteger(stem.sampleRate) || stem.sampleRate <= 0 ||
      typeof stem.channels !== "number" || !Number.isSafeInteger(stem.channels) || stem.channels < 1 || stem.channels > 2 ||
      typeof stem.frames !== "number" || !Number.isSafeInteger(stem.frames) || stem.frames <= 0 ||
      stem.sourceSampleStart !== 0 ||
      typeof stem.sourceSampleEnd !== "number" || !Number.isSafeInteger(stem.sourceSampleEnd) ||
      stem.sourceSampleEnd !== stem.frames ||
      typeof stem.durationSeconds !== "number" || !Number.isFinite(stem.durationSeconds) ||
      Math.abs(stem.durationSeconds - stem.frames / stem.sampleRate) > 1 / stem.sampleRate) {
      throw new Error(`Completed job is missing valid full-length ${name} stem metadata.`);
    }
    return {
      name,
      url: stem.url,
      sampleRate: stem.sampleRate,
      channels: stem.channels,
      frames: stem.frames,
      sourceSampleStart: stem.sourceSampleStart,
      sourceSampleEnd: stem.sourceSampleEnd,
      durationSeconds: stem.durationSeconds,
      fileSizeBytes: stem.fileSizeBytes ?? 0,
    };
  });
  const reference = descriptors[0];
  if (descriptors.some((stem) => stem.sampleRate !== reference.sampleRate ||
    stem.channels !== reference.channels || stem.frames !== reference.frames)) {
    throw new Error("The four complete stems do not share one source sample timeline.");
  }

  // Fetch one complete file at a time to avoid holding four encoded WAVs in
  // memory together. Metadata alone never makes a stem ready: each response
  // is size-checked and decoded before the four-stem set is registered.
  const stems = {} as Record<StemName, Float32Array[]>;
  for (const stem of descriptors) {
    const response = await fetcher(apiUrl(stem.url), { signal });
    if (!response.ok) {
      throw new Error(`Could not download complete ${stem.name} stem (${response.status}).`);
    }
    const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType && !["audio/wav", "audio/wave", "audio/x-wav", "application/octet-stream"].includes(contentType)) {
      throw new Error(`${stem.name} endpoint returned unexpected content type ${contentType}.`);
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 ||
      (typeof stem.fileSizeBytes === "number" && stem.fileSizeBytes > 0 && bytes.byteLength !== stem.fileSizeBytes)) {
      throw new Error(`${stem.name} download is empty or does not match its declared file size.`);
    }
    stems[stem.name] = decodeStemWav(bytes, stem);
  }
  const section: SeparatedSection = {
    id: `full-${job.id}`,
    index: 0,
    startBar: 0,
    endBar: 0,
    startTime: 0,
    endTime: reference.frames / reference.sampleRate,
    startSample: 0,
    endSample: reference.frames,
    sampleRate: reference.sampleRate,
    kind: "bars",
    stems,
  };
  return { sections: [section] };
}

export function validateBeatGrid(grid: BeatGrid, job: BackendJob): BeatGrid {
  if (job.status !== "SUCCEEDED") {
    throw new Error("A whole-song drum grid is available only after the backend job succeeds.");
  }
  if (grid.schemaVersion !== 1 || grid.jobId !== job.id || grid.projectId !== job.project_id) {
    throw new Error("Backend beat grid does not belong to this completed job and project.");
  }

  const { sampleRate, channels, frames, durationSeconds, samplePositionUnit } = grid.audio;
  if (samplePositionUnit !== "frames" ||
    !Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
    !Number.isSafeInteger(channels) || channels < 1 || channels > 2 ||
    !Number.isSafeInteger(frames) || frames <= 0 ||
    !Number.isFinite(durationSeconds) ||
    Math.abs(durationSeconds - frames / sampleRate) > 1 / sampleRate) {
    throw new Error("Backend beat grid has invalid original-source audio metadata.");
  }

  const drumManifest = job.result_metadata.stems?.drums;
  if (!drumManifest || drumManifest.sampleRate !== sampleRate ||
    drumManifest.channels !== channels || drumManifest.frames !== frames) {
    throw new Error("Backend beat grid does not match the completed drums stem source timeline.");
  }
  if (grid.analysis.inputStem !== "drums") {
    throw new Error("DubPad requires whole-song drum analysis, not analysis of the original mix.");
  }
  if (!Number.isInteger(grid.analysis.beatsPerBar) ||
    grid.analysis.beatsPerBar < 2 || grid.analysis.beatsPerBar > 12) {
    throw new Error("Backend beat grid has an invalid beats-per-bar value.");
  }
  if (grid.analysis.bpm !== null &&
    (!Number.isFinite(grid.analysis.bpm) || grid.analysis.bpm <= 0)) {
    throw new Error("Backend beat grid has an invalid tempo.");
  }

  const validateEvents = (events: BeatGrid["analysis"]["beats"], label: string) => {
    if (!Array.isArray(events)) throw new Error(`Backend ${label} events are missing.`);
    let previousSample = -1;
    for (const [index, event] of events.entries()) {
      if (!Number.isSafeInteger(event.samplePosition) ||
        event.samplePosition < 0 || event.samplePosition >= frames ||
        !Number.isFinite(event.timeSeconds) ||
        Math.round(event.timeSeconds * sampleRate) !== event.samplePosition ||
        event.samplePosition <= previousSample) {
        throw new Error(`Backend ${label} event ${index} is not a strictly increasing source-frame timestamp.`);
      }
      previousSample = event.samplePosition;
    }
  };
  validateEvents(grid.analysis.beats, "beat");
  validateEvents(grid.analysis.downbeats, "downbeat");
  if (grid.analysis.downbeats.length === 0) {
    throw new Error("Whole-song drum downbeat analysis is required before arrangement sectioning.");
  }

  return grid;
}

export async function fetchJobBeatGrid(
  job: BackendJob,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<BeatGrid> {
  const analysisUrl = job.result_metadata?.analysisUrl ?? `/jobs/${encodeURIComponent(job.id)}/analysis`;
  const grid = await responseJson<BeatGrid>(
    await fetcher(apiUrl(analysisUrl), { signal }),
    "Could not retrieve the backend whole-song drum analysis",
  );
  return validateBeatGrid(grid, job);
}

async function loadSuccessfulJob(job: BackendJob, signal?: AbortSignal): Promise<SeparatedSection[]> {
  const { sections: fullSections } = await fetchSuccessfulJobAudio(job, fetch, signal);
  if (signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
  const fullSong = fullSections[0];
  if (!fullSong || fullSong.startSample !== 0 ||
    fullSong.endSample !== fullSong.stems.drums[0]?.length) {
    throw new Error("The completed job did not provide one full-song source stem set.");
  }

  // The backend is a separator only. Keep its complete stems intact until the
  // browser worker has analyzed the original decoded mix.
  audioEngine.stop();
  audioEngine.clearPreparedBuffers();
  resetClips();
  addSeparatedSection(fullSong);
  setBackendProjectId(job.result_metadata.projectId ?? job.project_id);

  // Restored projects may already contain the browser's saved analysis result.
  const savedAnalysis = getProjectState().analysis;
  if (savedAnalysis) {
    setClientAnalysisTimeline(savedAnalysis, fullSong.sampleRate, fullSong.endSample);
    return segmentLoadedStemsAtDownbeats(savedAnalysis, fullSong.sampleRate, fullSong.endSample);
  }
  return [];
}

async function getJob(jobId: string, signal?: AbortSignal): Promise<BackendJob> {
  return responseJson<BackendJob>(await fetch(apiUrl(`jobs/${encodeURIComponent(jobId)}`), { signal }), "Could not retrieve separation job");
}

function websocketUrl(path: string) {
  const url = new URL(apiUrl(path));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export async function startBackendSeparationFromFile(
  file: File,
  audio: AudioBuffer,
  callbacks: BackendSeparationCallbacks,
  signal?: AbortSignal,
) {
  const projectResponse = await fetch(apiUrl("projects"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: file.name.replace(/\.[^.]+$/, "").slice(0, 200) || "DubPad Project" }),
    signal,
  });
  const project = await responseJson<{ id: string }>(projectResponse, "Could not create backend project");
  setBackendProjectId(project.id);
  const form = new FormData();
  form.set("file", file, file.name);
  form.set("sample_rate", String(audio.sampleRate));
  form.set("channels", String(audio.numberOfChannels));
  form.set("frame_count", String(audio.length));
  const uploadResponse = await fetch(apiUrl(`projects/${encodeURIComponent(project.id)}/audio`), { method: "POST", body: form, signal });
  const asset = await responseJson<{ id: string }>(uploadResponse, "Could not upload audio for HTDemucs");
  return startBackendSeparation(project.id, asset.id, callbacks, signal);
}

/** Starts HTDemucs and loads the four complete persisted stem files on success. */
export async function startBackendSeparation(
  projectId: string,
  audioAssetId: string,
  callbacks: BackendSeparationCallbacks,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
  const response = await fetch(apiUrl(`projects/${encodeURIComponent(projectId)}/jobs`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ audio_asset_id: audioAssetId, job_type: "separate" }),
    signal,
  });
  const job = await responseJson<BackendJob>(response, "Could not create separation job");
  setProjectStatus("separating");

  const socket = new WebSocket(websocketUrl(`jobs/${encodeURIComponent(job.id)}/events`));
  if (signal?.aborted) {
    socket.close();
    throw new DOMException("Operation aborted", "AbortError");
  }
  let manualClose = false;
  let completed = false;
  let completion: Promise<void> | undefined;

  const complete = () => {
    if (completion) return completion;
    completion = (async () => {
      let latest = await getJob(job.id, signal);
      while (latest.status === "QUEUED" || latest.status === "RUNNING") {
        await abortableDelay(1_000, signal);
        latest = await getJob(job.id, signal);
      }
      if (latest.status !== "SUCCEEDED") throw new Error(latest.error_message || `Separation job ${latest.status.toLowerCase()}.`);
      callbacks.onProgress?.({ stage: "LOADING_AUDIO", message: "Loading completed stems and their source timeline" });
      await loadSuccessfulJob(latest, signal);
      completed = true;
      callbacks.onComplete?.();
      socket.close();
    })().catch((error: unknown) => {
      completion = undefined;
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
      callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
    void completion.catch(() => undefined);
    return completion;
  };

  socket.onmessage = (message) => {
    if (signal?.aborted) return;
    try {
      const event = JSON.parse(String(message.data)) as BackendEvent;
      callbacks.onProgress?.(event);
      if (event.event === "stem.completed" && event.stem && STEM_NAMES.includes(event.stem as StemName)) {
        callbacks.onStemCompleted?.(event.stem as StemName, event.stem_metadata);
      }
      if (event.status === "SUCCEEDED") void complete().catch(() => undefined);
      if (event.status === "FAILED" || event.status === "CANCELLED") {
        manualClose = true;
        callbacks.onError?.(new Error(event.message || `Separation job ${event.status.toLowerCase()}.`));
        socket.close();
      }
    } catch (error) {
      callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  };
  socket.onerror = () => {
    if (!signal?.aborted) callbacks.onError?.(new Error("Separation job WebSocket connection failed."));
  };
  socket.onclose = () => {
    if (manualClose || completed || completion || signal?.aborted) return;
    // A WebSocket close is not job completion. Reconcile durable server state
    // and load validated stems/beat grid through the same completion path.
    void complete().catch(() => undefined);
  };
  const close = () => { manualClose = true; socket.close(); };
  signal?.addEventListener("abort", close, { once: true });
  return { jobId: job.id, close };
}

function abortableDelay(milliseconds: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Operation aborted", "AbortError"));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      window.clearTimeout(timer);
      reject(new DOMException("Operation aborted", "AbortError"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Restores a successful job from project and analysis metadata after reconnect or reload. */
export async function recoverBackendJob(jobId: string, signal?: AbortSignal): Promise<number> {
  let job = await getJob(jobId, signal);
  while (job.status === "QUEUED" || job.status === "RUNNING") {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, 1_500);
      signal?.addEventListener("abort", () => {
        window.clearTimeout(timer);
        reject(new DOMException("Job recovery cancelled", "AbortError"));
      }, { once: true });
    });
    job = await getJob(jobId, signal);
  }
  if (job.status !== "SUCCEEDED") throw new Error(job.error_message || `Separation job is ${job.status.toLowerCase()}.`);
  const sections = await loadSuccessfulJob(job, signal);
  return sections.length;
}
