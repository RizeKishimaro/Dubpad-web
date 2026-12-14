import { ANALYSIS_VERSION, type AnalysisResult } from "../features/audio-analysis/analysisClient";
import { API_BASE_URL } from "./api";

export type ReusableStemJob = {
  id: string;
  project_id: string;
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  progress: number;
  error_message: string | null;
  result_metadata: {
    projectId?: string;
    stems?: Partial<Record<"drums" | "bass" | "other" | "vocals", {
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

function apiUrl(path: string) {
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE_URL.replace(/\/$/, "")}/${path.replace(/^\/+/, "")}`;
}

export async function hashFileSha256(file: Blob): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") return null;
  const digest = await subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isAnalysisResult(value: unknown): value is AnalysisResult {
  if (!value || typeof value !== "object") return false;
  const analysis = value as Partial<AnalysisResult>;
  return typeof analysis.bpm === "number"
    && typeof analysis.meter === "number"
    && typeof analysis.duration === "number"
    && Array.isArray(analysis.beats)
    && Array.isArray(analysis.downbeats)
    && Array.isArray(analysis.bars);
}

type SavedSongPayload = {
  project_id?: string;
  job?: ReusableStemJob;
  analysis?: {
    sample_rate?: number;
    engine_version?: string;
    result?: unknown;
  } | null;
};

async function lookupSavedSong(
  sha256: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<{
  job: ReusableStemJob;
  analysis: { sampleRate: number; engineVersion: string; result: AnalysisResult } | null;
} | null> {
  const response = await fetcher(apiUrl(`songs/${sha256}`), { signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Saved song lookup failed (${response.status}).`);
  const body = await response.json() as SavedSongPayload;
  const job = body.job;
  if (!job?.id || !job.project_id || job.status !== "SUCCEEDED") {
    throw new Error("Saved song response is missing a completed separation.");
  }
  if (body.project_id && body.project_id !== job.project_id) {
    throw new Error("Saved song response does not match its separation job.");
  }
  const saved = body.analysis;
  if (!saved || typeof saved.sample_rate !== "number" || typeof saved.engine_version !== "string" || !isAnalysisResult(saved.result)) {
    return { job, analysis: null };
  }
  return {
    job,
    analysis: {
      sampleRate: saved.sample_rate,
      engineVersion: saved.engine_version,
      result: saved.result,
    },
  };
}

function reuseWasCancelled(error: unknown, signal?: AbortSignal) {
  return signal?.aborted === true || (error instanceof DOMException && error.name === "AbortError");
}

/** Hash the file, reuse saved stems when they match, otherwise separate as usual. */
export async function beginSavedStemImport(args: {
  file: Blob;
  sampleRate: number;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  loadJob: (job: ReusableStemJob, signal?: AbortSignal) => Promise<void>;
  warn?: (error: unknown) => void;
  onReusedStems: (analysis: AnalysisResult | null) => void | Promise<void>;
  separate: () => Promise<void>;
}): Promise<void> {
  const fetcher = args.fetcher ?? fetch;
  const warn = args.warn ?? ((error: unknown) => {
    console.warn("Saved stem reuse failed; separating again.", error);
  });
  // Normal separation runs outside the try below, so its own errors (such as a
  // failed upload) reach the caller instead of being treated as a reuse failure.
  let separateNormally = false;
  try {
    const sha256 = await hashFileSha256(args.file);
    const saved = sha256 ? await lookupSavedSong(sha256, fetcher, args.signal) : null;
    if (!saved) {
      separateNormally = true;
    } else {
      await args.loadJob(saved.job, args.signal);
      const savedAnalysis = saved.analysis;
      const analysis = savedAnalysis
        && savedAnalysis.engineVersion === ANALYSIS_VERSION
        && savedAnalysis.sampleRate === args.sampleRate
        ? savedAnalysis.result
        : null;
      await args.onReusedStems(analysis);
    }
  } catch (error) {
    if (reuseWasCancelled(error, args.signal)) throw error;
    warn(error);
    separateNormally = true;
  }
  if (separateNormally) await args.separate();
}

export async function saveBrowserAnalysis(
  projectId: string,
  analysis: AnalysisResult,
  sampleRate: number,
  channels: number,
  frameCount: number,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetcher(apiUrl(`projects/${encodeURIComponent(projectId)}/analysis`), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sample_rate: sampleRate,
      channels,
      frame_count: frameCount,
      engine_version: ANALYSIS_VERSION,
      result: analysis,
    }),
    signal,
  });
  if (!response.ok) throw new Error(`Could not save beat analysis (${response.status}).`);
}
