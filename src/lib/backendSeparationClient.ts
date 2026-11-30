import { API_BASE_URL } from "./api";
import { audioEngine } from "../features/audio-engine/AudioEngine";
import type { SeparationSection, StemName } from "../features/stem-separation/chunkEngine";
import type { SeparatedSection } from "../features/stem-separation/separationScheduler";
import { assembleMasterTimelineSections } from "../features/stem-separation/separationPlan";
import { getClipState, registerSectionClips, resetClips, setClipLoop } from "../stores/clip.store";
import { restoreClipSnapshot, type AudioClip } from "../stores/clip.store";
import {
  addServerSegment,
  finishSeparation,
  getProjectState,
  setArrangementSections,
  setBackendBeatTimeline,
  setProjectError,
  setProjectStatus,
  setSegmentSizePreference,
  restoreProjectSnapshot,
  type ProjectState,
} from "../stores/project.store";
import { replaceLocalSections, saveBackendJobId } from "./localProjectStore";

export type AnalysisStrategy = "mix_first" | "drums_first";
const BACKEND_API_BASE = API_BASE_URL;
const STEM_NAMES = ["drums", "bass", "other", "vocals"] as const;
export type ArrangementSegmentSize = "1bar" | "2bars" | "4bars" | "beat";

export type BeatGridEvent = { timeSeconds: number; samplePosition: number; bar?: number };
export type BeatGrid = {
  schemaVersion: number;
  jobId: string;
  projectId: string;
  audio: {
    sampleRate: number;
    channels: number;
    frames: number;
    durationSeconds: number;
    samplePositionUnit: "frames";
    stems: Record<StemName, string>;
  };
  analysis: {
    engine: string;
    engineVersion: string | null;
    modelVersion: string | null;
    inputStem: string;
    bpm: number | null;
    beatsPerBar: number;
    beats: BeatGridEvent[];
    downbeats: BeatGridEvent[];
    metadata: unknown;
  };
};

export type BackendJob = {
  id: string;
  project_id: string;
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  progress: number;
  error_message: string | null;
  result_metadata: {
    projectId?: string;
    analysisUrl?: string;
    segmentsManifestUrl?: string;
    stems?: Partial<Record<StemName, { url?: string; sampleRate?: number; channels?: number; frames?: number }>>;
  };
};

type ProjectStem = {
  name: StemName;
  audioUrl: string;
  sampleRate: number;
  channels: number;
  frames: number;
  durationSeconds: number;
  fileSizeBytes: number;
};

type BackendProject = {
  project: { id: string };
  stems: ProjectStem[];
};

export type BackendSegmentManifestEntry = {
  segmentId: string;
  projectId: string;
  jobId: string;
  segmentIndex: number;
  barNumber: number | null;
  startSample: number;
  endSample: number;
  startTime: number;
  endTime: number;
  durationSeconds: number;
  sampleRate: number;
  channels: number;
  frameCount: number;
  audioFormat: string;
  status: string;
  stems: Partial<Record<StemName, {
    url?: string;
    sampleRate?: number;
    channels?: number;
    frameCount?: number;
    audioFormat?: string;
  }>>;
};

/**
 * Rebuild the same four-bar playback blocks used by live `segment.ready`
 * events from the durable project manifest. WebSocket events are transient;
 * this manifest is the recovery source after a reconnect or missed event.
 */
export function sectionsFromSegmentManifest(
  entries: BackendSegmentManifestEntry[],
  projectId: string,
  jobId: string,
  sampleRate: number,
  channels: number,
  totalFrames: number,
): SeparatedSection[] {
  if (!entries.length || !Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
    !Number.isSafeInteger(channels) || channels < 1 || channels > 2 ||
    !Number.isSafeInteger(totalFrames) || totalFrames <= 0) {
    throw new Error("Completed project segment manifest is empty or has invalid audio metadata.");
  }

  const ordered = entries.filter((entry) => entry.jobId === jobId)
    .slice().sort((left, right) => left.segmentIndex - right.segmentIndex);
  if (!ordered.length) throw new Error("Completed job has no segments in its project manifest.");

  const segments = ordered.map((entry): SeparatedSection => {
    const frames = entry.endSample - entry.startSample;
    if (entry.projectId !== projectId || entry.status !== "READY" ||
      !Number.isSafeInteger(entry.segmentIndex) || entry.segmentIndex < 0 ||
      !entry.segmentId || entry.audioFormat !== "wav" ||
      entry.sampleRate !== sampleRate || entry.channels !== channels ||
      !Number.isSafeInteger(entry.startSample) || !Number.isSafeInteger(entry.endSample) ||
      entry.startSample < 0 || frames <= 0 || entry.frameCount !== frames ||
      entry.startTime !== entry.startSample / sampleRate ||
      entry.endTime !== entry.endSample / sampleRate ||
      Math.abs(entry.durationSeconds - frames / sampleRate) > 1 / sampleRate) {
      throw new Error(`Segment ${entry.segmentId || entry.segmentIndex} has invalid timeline metadata.`);
    }

    const serverStems: NonNullable<SeparatedSection["serverStems"]> = {};
    for (const stem of STEM_NAMES) {
      const descriptor = entry.stems?.[stem];
      if (!descriptor?.url || descriptor.audioFormat !== "wav" ||
        descriptor.sampleRate !== sampleRate || descriptor.channels !== channels ||
        descriptor.frameCount !== frames) {
        throw new Error(`Segment ${entry.segmentId} is missing a valid ${stem} asset.`);
      }
      serverStems[stem] = {
        parts: [{
          url: apiUrl(descriptor.url), sampleRate, channels, frames,
          startSample: entry.startSample, endSample: entry.endSample, audioFormat: "wav",
        }],
        sampleRate, channels, frames, audioFormat: "wav",
      };
    }

    const barNumber = entry.barNumber;
    return {
      id: entry.segmentId,
      index: entry.segmentIndex,
      startBar: barNumber ?? 0,
      endBar: barNumber === null ? 0 : barNumber + 1,
      startTime: entry.startTime,
      endTime: entry.endTime,
      startSample: entry.startSample,
      endSample: entry.endSample,
      sampleRate,
      kind: barNumber === null ? "pickup" : "bars",
      serverStems,
      stems: { drums: [], bass: [], other: [], vocals: [] },
    };
  });

  let nextSample = 0;
  segments.forEach((segment, index) => {
    if (segment.index !== index || segment.startSample !== nextSample) {
      throw new Error(`Project segment manifest has a missing, duplicate, or overlapping range at index ${index}.`);
    }
    nextSample = segment.endSample;
  });
  if (nextSample !== totalFrames) {
    throw new Error(`Project segment manifest covers ${nextSample} of ${totalFrames} source frames.`);
  }

  const sections: SeparatedSection[] = [];
  const firstBarNumber = segments.find((segment) => segment.kind !== "pickup")?.startBar ?? null;
  const grouped = new Map<number, SeparatedSection[]>();
  for (const segment of segments) {
    if (segment.kind === "pickup" || firstBarNumber === null) {
      sections.push(segment);
      continue;
    }
    const groupKey = Math.floor((segment.startBar - firstBarNumber) / 4);
    const group = grouped.get(groupKey) ?? [];
    group.push(segment);
    grouped.set(groupKey, group);
  }

  for (const group of grouped.values()) {
    const first = group[0];
    const last = group[group.length - 1];
    let boundary = first.startSample;
    for (const segment of group) {
      if (segment.startSample !== boundary) {
        throw new Error(`Project segment group is not contiguous at ${segment.id}.`);
      }
      boundary = segment.endSample;
    }
    const serverStems: NonNullable<SeparatedSection["serverStems"]> = {};
    for (const stem of STEM_NAMES) {
      const parts = group.flatMap((segment) => segment.serverStems![stem]!.parts);
      serverStems[stem] = {
        parts,
        sampleRate,
        channels,
        frames: parts.reduce((sum, part) => sum + part.frames, 0),
        audioFormat: "wav",
      };
    }
    sections.push({
      id: `block-${first.startSample}-${last.endSample}`,
      index: first.index,
      startBar: first.startBar,
      endBar: last.endBar,
      startTime: first.startTime,
      endTime: last.endTime,
      startSample: first.startSample,
      endSample: last.endSample,
      sampleRate,
      kind: first.kind,
      serverStems,
      stems: { drums: [], bass: [], other: [], vocals: [] },
    });
  }
  return sections.sort((left, right) => left.startSample - right.startSample);
}

type BackendProjectDetails = {
  project: { id: string; name: string };
  project_state: Partial<ProjectState> & { clips?: AudioClip[] | Record<string, AudioClip> };
  jobs: BackendJob[];
  audio_assets: Array<{ original_filename: string; content_type: string }>;
  stems: ProjectStem[];
};

/** Restore the last server project by ID; audio remains segment-fetched on demand. */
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

type BackendStemMetadata = {
  name?: string;
  url?: string;
  sample_rate?: number;
  channels?: number;
  frame_count?: number;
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
  chunk?: Record<string, unknown> & { segmentId?: string; projectId?: string; jobId?: string; segmentIndex?: number; barNumber?: number | null; startSample?: number; endSample?: number; startTime?: number; endTime?: number; sampleRate?: number; channels?: number; frameCount?: number; audioFormat?: string; stems?: Record<string, { url?: string; sampleRate?: number; channels?: number; frameCount?: number; audioFormat?: string }> };
  stem?: string;
  stem_metadata?: BackendStemMetadata;
};

export type BackendSeparationCallbacks = {
  onProgress?: (event: BackendEvent) => void;
  onStemCompleted?: (stem: StemName) => void;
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
  for (const name of STEM_NAMES) {
    if (stems[name].length !== channels || stems[name].some((channel) => channel.length !== frames)) {
      throw new Error(`${name} stem does not match the shared source sample timeline.`);
    }
  }

  for (const event of [...grid.analysis.beats, ...grid.analysis.downbeats]) {
    if (!Number.isSafeInteger(event.samplePosition) || event.samplePosition < 0 || event.samplePosition > frames ||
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
    await replaceLocalSections(regrouped);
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
  _segmentSize: ArrangementSegmentSize = "4bars",
): Promise<{ grid: BeatGrid; sections: SeparatedSection[] }> {
  // Retained for API compatibility; server-published segments define the block size.
  void _segmentSize;
  if (job.status !== "SUCCEEDED") throw new Error(`Separation job is ${job.status.toLowerCase()}.`);
  const projectId = job.result_metadata?.projectId;
  const analysisPath = job.result_metadata?.analysisUrl;
  const manifestPath = job.result_metadata?.segmentsManifestUrl;
  if (!projectId || projectId !== job.project_id || !analysisPath || !manifestPath) {
    throw new Error("Successful job metadata is missing its matching project ID, analysisUrl, or segmentsManifestUrl.");
  }
  const [projectResponse, analysisResponse, manifestResponse] = await Promise.all([
    fetcher(apiUrl(`projects/${encodeURIComponent(projectId)}`), { signal }),
    fetcher(apiUrl(analysisPath), { signal }),
    fetcher(apiUrl(manifestPath), { signal }),
  ]);
  const project = await responseJson<BackendProject>(projectResponse, "Could not load project metadata");
  const grid = await responseJson<BeatGrid>(analysisResponse, "Could not load the saved beat grid");
  const manifest = await responseJson<BackendSegmentManifestEntry[]>(manifestResponse, "Could not load the completed segment manifest");
  if (project.project.id !== projectId || grid.projectId !== projectId || grid.jobId !== job.id ||
    grid.audio.samplePositionUnit !== "frames") {
    throw new Error("Project, job, and analysis metadata do not describe the same source timeline.");
  }
  // segment.ready events are useful for progressive UI updates but are not
  // durable. Rebuild the final section set from the server manifest so a
  // reconnect or early WebSocket event cannot leave part of the song missing.
  const sections = sectionsFromSegmentManifest(
    manifest, projectId, job.id, grid.audio.sampleRate, grid.audio.channels, grid.audio.frames,
  );
  return { grid, sections };
}

async function loadSuccessfulJob(job: BackendJob, signal?: AbortSignal): Promise<SeparatedSection[]> {
  const segmentSize = getProjectState().segmentSize;
  const { grid, sections } = await fetchSuccessfulJobAudio(job, fetch, signal, segmentSize);
  audioEngine.stop();
  audioEngine.clearPreparedBuffers();
  resetClips();
  setBackendBeatTimeline(grid, sections, segmentSize);
  for (const section of sections) registerSectionClips(section);
  finishSeparation();
  return sections;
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
  strategy: AnalysisStrategy,
  callbacks: BackendSeparationCallbacks,
  beatsPerBar = 4,
  signal?: AbortSignal,
) {
  const projectResponse = await fetch(apiUrl("projects"), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: file.name.replace(/\.[^.]+$/, "").slice(0, 200) || "DubPad Project" }),
    signal,
  });
  const project = await responseJson<{ id: string }>(projectResponse, "Could not create backend project");
  const form = new FormData();
  form.set("file", file, file.name);
  form.set("sample_rate", String(audio.sampleRate));
  form.set("channels", String(audio.numberOfChannels));
  form.set("frame_count", String(audio.length));
  const uploadResponse = await fetch(apiUrl(`projects/${encodeURIComponent(project.id)}/audio`), { method: "POST", body: form, signal });
  const asset = await responseJson<{ id: string }>(uploadResponse, "Could not upload audio for HTDemucs");
  return startBackendSeparation(project.id, asset.id, strategy, callbacks, beatsPerBar, signal);
}

/** Starts HTDemucs and consumes server-published segments plus beat-grid metadata. */
export async function startBackendSeparation(
  projectId: string,
  audioAssetId: string,
  strategy: AnalysisStrategy,
  callbacks: BackendSeparationCallbacks,
  beatsPerBar = 4,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
  const response = await fetch(apiUrl(`projects/${encodeURIComponent(projectId)}/jobs`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ audio_asset_id: audioAssetId, job_type: "separate", analysis_strategy: strategy, beats_per_bar: beatsPerBar }),
    signal,
  });
  const job = await responseJson<BackendJob>(response, "Could not create separation job");
  await saveBackendJobId(job.id);
  setProjectStatus("separating");

  const socket = new WebSocket(websocketUrl(`jobs/${encodeURIComponent(job.id)}/events`));
  if (signal?.aborted) {
    socket.close();
    throw new DOMException("Operation aborted", "AbortError");
  }
  let manualClose = false;
  let completed = false;
  let completion: Promise<void> | undefined;

  const pendingBarGroups = new Map<number, SeparatedSection[]>();
  const barsPerPlaybackBlock = 4;
  let firstBarNumber: number | null = null;

  const publishGroupedSegments = (groupKey: number, segments: SeparatedSection[]) => {
    const ordered = [...segments].sort((left, right) => left.startSample - right.startSample);
    if (!ordered.length) return;
    for (let index = 1; index < ordered.length; index++) {
      if (ordered[index - 1].endSample !== ordered[index].startSample) {
        console.warn("[Backend separation] Non-contiguous segments; leaving this group uncombined", {
          groupKey, previous: ordered[index - 1].id, next: ordered[index].id,
        });
        ordered.forEach((section) => {
          addServerSegment(section, getProjectState().segmentSize);
          registerSectionClips(section);
        });
        return;
      }
    }
    const first = ordered[0];
    const last = ordered[ordered.length - 1];
    const serverStems: NonNullable<SeparatedSection["serverStems"]> = {};
    for (const stem of STEM_NAMES) {
      const firstSource = first.serverStems?.[stem];
      if (!firstSource) return;
      const parts = ordered.flatMap((section) => {
        const source = section.serverStems?.[stem];
        return source?.parts ?? [];
      });
      if (!parts.length || parts.some((part) => part.sampleRate !== firstSource.sampleRate ||
        part.channels !== firstSource.channels)) return;
      serverStems[stem] = {
        parts,
        sampleRate: firstSource.sampleRate,
        channels: firstSource.channels,
        frames: ordered.reduce((total, section) => total + (section.serverStems?.[stem]?.frames ?? 0), 0),
        audioFormat: "wav",
      };
    }
    const section: SeparatedSection = {
      id: `block-${first.startSample}-${last.endSample}`,
      index: first.index,
      startBar: first.startBar,
      endBar: last.endBar,
      startTime: first.startTime,
      endTime: last.endTime,
      startSample: first.startSample,
      endSample: last.endSample,
      sampleRate: first.sampleRate,
      kind: first.kind,
      serverStems,
      stems: { drums: [], bass: [], other: [], vocals: [] },
    };
    addServerSegment(section, getProjectState().segmentSize);
    registerSectionClips(section);
    pendingBarGroups.delete(groupKey);
  };

  const flushPendingBarGroups = () => {
    for (const [groupKey, segments] of pendingBarGroups) publishGroupedSegments(groupKey, segments);
  };

  const publishServerSegment = (event: BackendEvent) => {
    const chunk = event.chunk;
    if (!chunk || chunk.projectId !== projectId || chunk.jobId !== job.id) return;
    const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
    const segmentId = typeof chunk.segmentId === "string" ? chunk.segmentId : null;
    const index = number(chunk.segmentIndex);
    const startSample = number(chunk.startSample);
    const endSample = number(chunk.endSample);
    const startTime = number(chunk.startTime);
    const endTime = number(chunk.endTime);
    const sampleRate = number(chunk.sampleRate);
    const channels = number(chunk.channels);
    const frameCount = number(chunk.frameCount);
    const rawStems = chunk.stems;
    if (!segmentId || index === null || startSample === null || endSample === null ||
      startTime === null || endTime === null || sampleRate === null || channels === null ||
      frameCount === null || chunk.audioFormat !== "wav" || endSample <= startSample ||
      frameCount !== endSample - startSample || channels < 1 || channels > 2 ||
      sampleRate <= 0 || !rawStems || typeof rawStems !== "object") return;
    const serverStems: NonNullable<SeparatedSection["serverStems"]> = {};
    for (const stem of STEM_NAMES) {
      const descriptor = (rawStems as Record<string, unknown>)[stem] as Record<string, unknown> | undefined;
      if (!descriptor || typeof descriptor.url !== "string" || descriptor.audioFormat !== "wav" ||
        number(descriptor.sampleRate) !== sampleRate || number(descriptor.channels) !== channels ||
        number(descriptor.frameCount) !== frameCount) continue;
      serverStems[stem] = {
        parts: [{
          url: apiUrl(descriptor.url), sampleRate, channels, frames: frameCount,
          startSample, endSample, audioFormat: "wav",
        }],
        sampleRate, channels, frames: frameCount, audioFormat: "wav",
      };
    }
    if (STEM_NAMES.some((stem) => !serverStems[stem])) {
      console.warn("[Backend separation] Ignoring incomplete segment manifest", segmentId);
      return;
    }
    const barNumber = number(chunk.barNumber);
    const section: SeparatedSection = {
      id: segmentId, index, startBar: barNumber ?? 0, endBar: barNumber === null ? 0 : barNumber + 1,
      startTime, endTime, startSample, endSample, sampleRate,
      kind: barNumber === null ? "pickup" : "bars",
      serverStems, stems: { drums: [], bass: [], other: [], vocals: [] },
    };
    // Pickup material is not part of the bar grid; keep it as its own block.
    if (barNumber === null) {
      addServerSegment(section, getProjectState().segmentSize);
      registerSectionClips(section);
      return;
    }
    firstBarNumber ??= barNumber;
    const groupKey = Math.floor((barNumber - firstBarNumber) / barsPerPlaybackBlock);
    // Segment events can split a bar into multiple pieces. Finalize a block
    // only after the stream advances into the next four-bar window.
    for (const [pendingKey, pendingSegments] of pendingBarGroups) {
      if (pendingKey < groupKey) publishGroupedSegments(pendingKey, pendingSegments);
    }
    const group = pendingBarGroups.get(groupKey) ?? [];
    if (!group.some((item) => item.id === section.id)) group.push(section);
    pendingBarGroups.set(groupKey, group);
  };

  const complete = () => {
    if (completion) return completion;
    completion = (async () => {
      let latest = await getJob(job.id, signal);
      while (latest.status === "QUEUED" || latest.status === "RUNNING") {
        await abortableDelay(1_000, signal);
        latest = await getJob(job.id, signal);
      }
      if (latest.status !== "SUCCEEDED") throw new Error(latest.error_message || `Separation job ${latest.status.toLowerCase()}.`);
      flushPendingBarGroups();
      callbacks.onProgress?.({ stage: "LOADING_AUDIO", message: "Loading beat-grid metadata and quantized 4-bar stem blocks" });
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
      if (event.event === "segment.ready") publishServerSegment(event);
      callbacks.onProgress?.(event);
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
    void (async () => {
      await recoverBackendJob(job.id, signal);
      completed = true;
      callbacks.onComplete?.();
    })().catch((error: unknown) => callbacks.onError?.(error instanceof Error ? error : new Error(String(error))));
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
  return (await loadSuccessfulJob(job, signal)).length;
}
