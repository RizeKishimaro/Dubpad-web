import type { AudioClip } from "../stores/clip.store";
import type { ProjectState } from "../stores/project.store";
import type { SeparatedSection } from "../features/stem-separation/separationScheduler";

const DB_NAME = "dubpad-local-projects";
export const ACTIVE_LOCAL_PROJECT_ID = "active";
const ACTIVE_PROJECT_ID = ACTIVE_LOCAL_PROJECT_ID;

type PersistedProjectState = Pick<ProjectState,
  "analysis" | "masterTimeline" | "beatMarkerGrid" | "timelineCorrections" |
  "beatSnapMode" | "downbeatPhaseOffsetSamples" | "segmentSize" | "sections" | "status">;

export type LocalProjectRecord = {
  id: typeof ACTIVE_PROJECT_ID;
  fileName: string;
  fileType: string;
  state: PersistedProjectState;
  clips: Record<string, AudioClip>;
  backendJobId?: string;
  savedAt: number;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 3);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("projects")) database.createObjectStore("projects", { keyPath: "id" });
      if (!database.objectStoreNames.contains("jobLinks")) database.createObjectStore("jobLinks", { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB could not be opened."));
  });
}

async function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction was aborted."));
  });
}

export async function saveBackendJobId(jobId: string) {
  const database = await openDb();
  try {
    const transaction = database.transaction("jobLinks", "readwrite");
    transaction.objectStore("jobLinks").put({ id: ACTIVE_PROJECT_ID, backendJobId: jobId });
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function clearLocalProject() {
  const database = await openDb();
  try {
    const transaction = database.transaction(["projects", "jobLinks"], "readwrite");
    transaction.objectStore("projects").clear();
    transaction.objectStore("jobLinks").clear();
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("Could not clear local project."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Local project clear was aborted."));
    });
  } finally {
    database.close();
  }
}

export async function loadLocalProject(): Promise<{ project: LocalProjectRecord; sections: SeparatedSection[] } | null> {
  const database = await openDb();
  try {
    const project = await requestResult(database.transaction("projects").objectStore("projects").get(ACTIVE_PROJECT_ID)) as LocalProjectRecord | undefined;
    if (!project) return null;
    const jobLink = await requestResult(database.transaction("jobLinks").objectStore("jobLinks").get(ACTIVE_PROJECT_ID)) as { backendJobId?: string } | undefined;
    if (jobLink?.backendJobId) project.backendJobId = jobLink.backendJobId;
    // Legacy section/chunk records are intentionally not read here. Decoded
    // stem PCM belongs only in the active in-memory AudioEngine cache; server
    // assets/job recovery are the source for audio after a reload.
    return { project, sections: [] };
  } finally {
    database.close();
  }
}
