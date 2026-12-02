import { API_BASE_URL } from "./api";
import { audioEngine } from "../features/audio-engine/AudioEngine";
import type { SeparationSection, StemName } from "../features/stem-separation/chunkEngine";
import type { SeparatedSection } from "../features/stem-separation/separationScheduler";
import { assembleMasterTimelineSections } from "../features/stem-separation/separationPlan";
import { getClipState, registerSectionClips, resetClips, setClipLoop } from "../stores/clip.store";
import { restoreClipSnapshot, type AudioClip } from "../stores/clip.store";
import {
  getProjectState,
  setBackendProjectId,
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

type BeatGrid = {
  audio: {
    sampleRate: number;
    frames: number;
    channels: number;
    durationSeconds: number;
  };
  analysis: {
    beatsPerBar: number;
    beats: Array<{ samplePosition: number; timeSeconds: number }>;
    downbeats: Array<{ samplePosition: number; timeSeconds: number }>;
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
    stems?: Partial<Record<StemName, {
      url?: string;
      sampleRate?: number;
      channels?: number;
      frames?: number;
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
    segmentSize: saved.segmentSize ?? "1bar",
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
  segmentSize: ArrangementSegmentSize = "1bar",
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
  if (ordered.some((section) => section.usesMasterStemBuffer)) {
    const master = ordered[0];
    return schedule.map((section) => ({
      ...section,
      sampleRate,
      usesMasterStemBuffer: true,
      // UI waveform rendering uses these zero-copy views; playback still reads
      // the canonical AudioBuffers and never creates section-local audio.
      stems: Object.fromEntries(STEM_NAMES.map((stem) => [
        stem,
        master.stems[stem].map((channel) => channel.subarray(section.startSample, section.endSample)),
      ])) as Record<StemName, Float32Array[]>,
    }));
  }
  const targets = schedule.map((section) => ({ ...section, sampleRate, stems: {} as SeparatedSection["stems"] }));
  const assembled = assembleMasterTimelineSections(ordered, targets, sampleRate);
  return assembled.map((section, index) => ({ ...section, kind: schedule[index].kind }));
}

/** Apply a segment-size change to the current arrangement without downloading stems again. */
export async function changeArrangementSegmentSize(segmentSize: ArrangementSegmentSize, force = false) {
  const project = getProjectState();
  if (!force && project.segmentSize === segmentSize) return;
  let sections = Object.values(project.completedSections);
  if (!sections.length || !project.masterTimeline) {
    setSegmentSizePreference(segmentSize);
    return;
  }
  try {
    const previousActiveClips = Object.values(getClipState().clips).filter((clip) => clip.active);
    const masterSnapshot = sections.some((section) => section.usesMasterStemBuffer)
      ? audioEngine.getMasterStemSnapshot()
      : null;
    if (sections.some((section) => section.usesMasterStemBuffer) && !masterSnapshot) {
      throw new Error("Canonical master stem buffers are unavailable; refusing to re-segment incomplete audio.");
    }
    if (masterSnapshot) sections = [masterSnapshot];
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
    if (masterSnapshot) audioEngine.prepareMasterStems(masterSnapshot);
    resetClips();
    setArrangementSections(regrouped, segmentSize);
    for (const section of regrouped) {
      if (!section.usesMasterStemBuffer) audioEngine.prepareSection(section);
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

async function loadSuccessfulJob(job: BackendJob, signal?: AbortSignal): Promise<SeparatedSection[]> {
  const segmentSize = getProjectState().segmentSize;
  const { sections } = await fetchSuccessfulJobAudio(job, fetch, signal);
  if (signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
  audioEngine.stop();
  audioEngine.clearPreparedBuffers();
  resetClips();
  setArrangementSections(sections, segmentSize);
  setBackendProjectId(job.result_metadata.projectId ?? job.project_id);
  for (const section of sections) {
    registerSectionClips(section);
  }
  return sections;
}

/** Slice the decoded full-length stems using one downbeat-derived source-frame grid. */
export async function segmentLoadedStemsAtDownbeats(
  downbeatFrames: number[],
  sampleRate: number,
  frameCount: number,
): Promise<SeparatedSection[]> {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 ||
    !Number.isSafeInteger(frameCount) || frameCount <= 0) {
    throw new Error("Cannot segment stems without valid source frame metadata.");
  }
  if (downbeatFrames.length < 2 ||
    downbeatFrames.some((frame, index) => !Number.isSafeInteger(frame) || frame < 0 ||
      frame >= frameCount || (index > 0 && frame <= downbeatFrames[index - 1]))) {
    throw new Error("Drum downbeats must be complete, strictly increasing parent sample frames before any track is split.");
  }
  const sourceSections = Object.values(getProjectState().completedSections);
  const full = sourceSections.find((section) =>
    section.startSample === 0 && section.endSample === frameCount && section.sampleRate === sampleRate);
  if (!full) throw new Error("Decoded complete stems are not registered on the expected source timeline.");
  for (const stem of STEM_NAMES) {
    const channels = full.stems[stem];
    if (!channels?.length || channels.length > 2 || channels.some((channel) => channel.length !== frameCount)) {
      throw new Error(`Decoded ${stem} stem does not contain the complete source frame range.`);
    }
  }

  // Keep detector output in its original integer source-frame coordinate system,
  // but group several downbeat intervals into each arrangement clip. The
  // project segment-size preference controls the grouping (1, 2, or 4 bars).
  const project = getProjectState();
  const segmentSize = project.segmentSize ?? "1bar";
  const beatFrames = project.masterTimeline?.beatSamples ?? [];
  const beatsPerBar = project.masterTimeline?.meter ?? 4;
  const schedule = buildSectionSchedule(
    "downbeat",
    sampleRate,
    frameCount,
    beatFrames,
    downbeatFrames,
    segmentSize,
    beatsPerBar,
  );
  const sections: SeparatedSection[] = schedule.map((section) => ({
    ...section,
    sampleRate,
    // Timeline descriptors only: audio remains in the canonical master buffers.
    usesMasterStemBuffer: true,
    // Subarray views retain source-frame coordinates without copying PCM.
    stems: Object.fromEntries(STEM_NAMES.map((stem) => [
      stem,
      full.stems[stem].map((channel) => channel.subarray(section.startSample, section.endSample)),
    ])) as Record<StemName, Float32Array[]>,
  }));
  if (!sections.length || sections[0].startSample !== 0 || sections.at(-1)?.endSample !== frameCount ||
    sections.some((section, index) => index > 0 && sections[index - 1].endSample !== section.startSample)) {
    throw new Error("Downbeat segmentation did not preserve the complete source frame range.");
  }

  audioEngine.stop();
  audioEngine.clearPreparedBuffers();
  audioEngine.prepareMasterStems(full);
  resetClips();
  setArrangementSections(sections, segmentSize);
  for (const section of sections) {
    registerSectionClips(section);
  }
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
  const sections = await loadSuccessfulJob(job, signal);
  const savedAnalysis = getProjectState().analysis;
  if (savedAnalysis && sections[0]) {
    await segmentLoadedStemsAtDownbeats(
      getProjectState().masterTimeline?.downbeatSamples ??
        savedAnalysis.downbeats.map((time) => Math.round(time * sections[0].sampleRate)),
      sections[0].sampleRate,
      sections[0].endSample,
    );
  }
  return sections.length;
}
