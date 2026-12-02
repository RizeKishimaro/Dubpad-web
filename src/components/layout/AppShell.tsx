import { useEffect, useRef, useState } from "react";
import {
  getClipState,
  registerSectionClips,
  resetClips,
  setClipStartTime,
  subscribeClips,
} from "../../stores/clip.store";

import { AudioImportScreen } from "../../features/audio-import/components/AudioImportScreen";
import { detectAudioTimeline } from "../../features/audio-analysis/audioDetection";
import { audioEngine } from "../../features/audio-engine/AudioEngine";
import { getAudioContext } from "../../features/audio-engine/AudioContextManager";
import { API_BASE_URL } from "../../lib/api";
import { restoreLastServerProject, segmentLoadedStemsAtDownbeats, startBackendSeparationFromFile } from "../../lib/backendSeparationClient";
import { getTransportSnapshot } from "../../stores/transport.store";
import type { SeparatedSection } from "../../features/stem-separation/separationScheduler";
import {
  setArrangementSections,
  setImportedAudio,
  setProjectStatus,
  setServerSaveStatus,
  setClientAnalysisTimeline,
  setProjectError,
  getProjectState,
  useProjectStoreSelector,
} from "../../stores/project.store";

import { SongCanvas } from "../../features/song-canvas/components/SongCanvas";
import { getArrangementRenderCount } from "../../features/song-canvas/components/arrangementMetrics";

import "./AppShell.css";

declare global {
  interface Window {
    __SONICLAB_E2E__?: {
      playArrangement: (position?: number) => Promise<void>;
      playClip: (clipId: string) => Promise<void>;
      setClipStartTime: (clipId: string, startTime: number) => void;
      pause: () => void;
      resume: () => Promise<void>;
      seek: (position: number) => void;
      stop: () => void;
      installSyntheticProject: (timelineStart: number, durationSeconds: number) => string[];
      installSyntheticMultiSectionProject: (durationSeconds: number, sectionCount: number) => string[];
      installRemoteSyntheticProject: (durationSeconds: number) => string[];
      replaceSyntheticProject: (timelineStart: number, durationSeconds: number) => string[];
      snapshot: () => {
        audioContextCurrentTime: number;
          transport: ReturnType<typeof getTransportSnapshot>;
        clips: ReturnType<typeof getClipState>["clips"];
        status: ReturnType<typeof getProjectState>["status"];
        masterTimelineReady: boolean;
          audioDiagnostics: ReturnType<typeof audioEngine.getDiagnostics>;
          arrangementRenderCount: number;
        sections: Array<{
          id: string;
          startSample: number;
          endSample: number;
          sampleRate: number;
          startTime: number;
          endTime: number;
          stemFrames: Record<"drums" | "bass" | "other" | "vocals", number[]>;
        }>;
      };
    };
  }
}

export function AppShell() {
  const project = useProjectStoreSelector((state) => ({
    file: state.file,
    analysis: state.analysis,
    masterTimeline: state.masterTimeline,
    beatMarkerGrid: state.beatMarkerGrid,
    timelineCorrections: state.timelineCorrections,
    beatSnapMode: state.beatSnapMode,
    segmentSize: state.segmentSize,
    downbeatPhaseOffsetSamples: state.downbeatPhaseOffsetSamples,
    sections: state.sections,
    backendProjectId: state.backendProjectId,
    status: state.status,
  }));

  const cancelCurrentJob = useRef<(() => void) | null>(null);
  const cancelCurrentAnalysis = useRef<(() => void) | null>(null);
  const activeImport = useRef(0);
  const [processingMessage, setProcessingMessage] = useState("");
  const [processingProgress, setProcessingProgress] = useState<number | null>(null);

  useEffect(() => () => {
    activeImport.current++;
    cancelCurrentJob.current?.();
    cancelCurrentAnalysis.current?.();
    audioEngine.stop();
  }, []);

  // Debounced server autosave contains only durable timeline and clip data.
  // Playback position, selection, hover and audio PCM are intentionally absent.
  useEffect(() => {
    if (!project.backendProjectId || project.status === "separating" || project.status === "idle") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const persist = () => {
      const current = getProjectState();
      if (!current.backendProjectId || cancelled) return;
      const clips = Object.values(getClipState().clips).map(({ id, stem, sectionId, sourceStartSample, sourceEndSample, startTime, endTime, parentClipId, childClipIds, splitDepth, active, loopEnabled }) => ({
        id, stem, sectionId, sourceStartSample, sourceEndSample, startTime, endTime, parentClipId, childClipIds, splitDepth, active, loopEnabled,
      }));
      const payload = {
        project_state: {
          schemaVersion: 1,
          analysis: current.analysis,
          masterTimeline: current.masterTimeline,
          beatMarkerGrid: current.beatMarkerGrid,
          timelineCorrections: current.timelineCorrections,
          beatSnapMode: current.beatSnapMode,
          downbeatPhaseOffsetSamples: current.downbeatPhaseOffsetSamples,
          segmentSize: current.segmentSize,
          sections: current.sections,
          clips,
        },
      };
      setServerSaveStatus("saving");
      void fetch(`${API_BASE_URL}/projects/${encodeURIComponent(current.backendProjectId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).then(async (response) => {
        if (!response.ok) throw new Error(`Project save failed (${response.status}): ${await response.text()}`);
        if (!cancelled) setServerSaveStatus("saved");
      }).catch((error: unknown) => {
        if (cancelled) return;
        setServerSaveStatus("error");
        console.warn("Could not save DubPad project to server", error);
      });
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(persist, 800);
    };
    schedule();
    const unsubscribe = subscribeClips(schedule);
    return () => {
      cancelled = true;
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [project.backendProjectId, project.analysis, project.masterTimeline, project.beatMarkerGrid,
    project.timelineCorrections, project.beatSnapMode, project.downbeatPhaseOffsetSamples,
    project.segmentSize, project.sections, project.status]);

  // Audio and project recovery use the backend only. No browser database is
  // opened or written during startup; decoded PCM remains in memory.
  useEffect(() => {
    const recoveryController = new AbortController();
    void restoreLastServerProject(recoveryController.signal).catch((error: unknown) => {
      if (!recoveryController.signal.aborted) {
        console.warn("Could not restore the server project", error);
      }
    });
    return () => recoveryController.abort();
  }, []);

  useEffect(() => {
    if (!import.meta.env.DEV || !new URLSearchParams(location.search).has("e2e")) {
      return;
    }

    const installSyntheticProject = (timelineStart: number, durationSeconds: number) => {
      audioEngine.stop();
      audioEngine.clearPreparedBuffers();
      resetClips();
      const context = getAudioContext();
      const sampleRate = context.sampleRate;
      const startSample = Math.round(timelineStart * sampleRate);
      const frameCount = Math.max(2, Math.round(durationSeconds * sampleRate));
      const stems = Object.fromEntries(([
        ["drums", 70], ["bass", 110], ["other", 220], ["vocals", 440],
      ] as const).map(([stem, frequency]) => {
        const pcm = new Float32Array(frameCount);
        for (let frame = 0; frame < frameCount; frame++) {
          pcm[frame] = Math.sin(2 * Math.PI * frequency * frame / sampleRate) * 0.2;
        }
        return [stem, [pcm]];
      })) as SeparatedSection["stems"];
      const id = `e2e-${Math.random().toString(36).slice(2)}`;
      const section: SeparatedSection = {
        id,
        index: 0,
        startBar: 1,
        endBar: 2,
        startSample,
        endSample: startSample + frameCount,
        startTime: startSample / sampleRate,
        endTime: (startSample + frameCount) / sampleRate,
        sampleRate,
        stems,
      };
      setArrangementSections([section], "4bars");
      audioEngine.prepareSection(section);
      registerSectionClips(section);
      return Object.keys(getClipState().clips);
    };

    const installSyntheticMultiSectionProject = (durationSeconds: number, sectionCount: number) => {
      audioEngine.stop();
      audioEngine.clearPreparedBuffers();
      resetClips();
      const sampleRate = getAudioContext().sampleRate;
      const totalFrames = Math.max(2, Math.round(durationSeconds * sampleRate));
      const count = Math.max(1, Math.min(64, Math.floor(sectionCount)));
      const boundaries = Array.from({ length: count + 1 }, (_, index) =>
        Math.round(totalFrames * index / count));
      const frequencies = { drums: 70, bass: 110, other: 220, vocals: 440 } as const;
      const sections = boundaries.slice(0, -1).map((startSample, index) => {
        const endSample = boundaries[index + 1];
        const stems = Object.fromEntries(Object.entries(frequencies).map(([stem, frequency]) => {
          const pcm = new Float32Array(endSample - startSample);
          for (let frame = 0; frame < pcm.length; frame++) {
            pcm[frame] = Math.sin(2 * Math.PI * frequency * (startSample + frame) / sampleRate) * 0.2;
          }
          return [stem, [pcm]];
        })) as SeparatedSection["stems"];
        return {
          id: `e2e-multi-${index}-${Math.random().toString(36).slice(2)}`,
          index,
          startBar: index + 1,
          endBar: index + 2,
          startSample,
          endSample,
          startTime: startSample / sampleRate,
          endTime: endSample / sampleRate,
          sampleRate,
          stems,
        } satisfies SeparatedSection;
      });
      setArrangementSections(sections, "1bar");
      for (const section of sections) {
        audioEngine.prepareSection(section);
        registerSectionClips(section);
      }
      return Object.keys(getClipState().clips);
    };

    const installRemoteSyntheticProject = (durationSeconds: number) => {
      audioEngine.stop();
      audioEngine.clearPreparedBuffers();
      resetClips();
      const sampleRate = getAudioContext().sampleRate;
      const frameCount = Math.max(2, Math.round(durationSeconds * sampleRate));
      const id = `e2e-remote-${Math.random().toString(36).slice(2)}`;
      const stemNames = ["drums", "bass", "other", "vocals"] as const;
      const section: SeparatedSection = {
        id, index: 0, startBar: 1, endBar: 2,
        startSample: 0, endSample: frameCount, startTime: 0, endTime: frameCount / sampleRate,
        sampleRate,
        serverStems: Object.fromEntries(stemNames.map((stem) => [stem, {
          parts: [{ url: `/e2e-audio/${stem}.wav`, sampleRate, channels: 1, frames: frameCount,
            startSample: 0, endSample: frameCount, audioFormat: "wav" as const }],
          sampleRate, channels: 1, frames: frameCount, audioFormat: "wav" as const,
        }])) as NonNullable<SeparatedSection["serverStems"]>,
        stems: { drums: [], bass: [], other: [], vocals: [] },
      };
      setArrangementSections([section], "4bars");
      registerSectionClips(section);
      return Object.keys(getClipState().clips);
    };

    window.__SONICLAB_E2E__ = {
      playArrangement: (position) => audioEngine.playArrangement(position),
      playClip: (clipId) => audioEngine.playClip(clipId),
      setClipStartTime: (clipId, startTime) => setClipStartTime(clipId, startTime),
      pause: () => audioEngine.pause(),
      resume: () => audioEngine.resume(),
      seek: (position) => audioEngine.seek(position),
      stop: () => audioEngine.stop(),
      installSyntheticProject,
      installSyntheticMultiSectionProject,
      installRemoteSyntheticProject,
      replaceSyntheticProject: installSyntheticProject,
      snapshot: () => ({
        audioContextCurrentTime: getAudioContext().currentTime,
        transport: getTransportSnapshot(),
        clips: getClipState().clips,
        status: getProjectState().status,
        masterTimelineReady: getProjectState().masterTimeline !== null,
        audioDiagnostics: audioEngine.getDiagnostics(),
        arrangementRenderCount: getArrangementRenderCount(),
        sections: Object.values(getProjectState().completedSections).map((section) => ({
          id: section.id,
          startSample: section.startSample,
          endSample: section.endSample,
          sampleRate: section.sampleRate,
          startTime: section.startTime,
          endTime: section.endTime,
          stemFrames: {
            drums: section.stems.drums.map((channel) => channel.length),
            bass: section.stems.bass.map((channel) => channel.length),
            other: section.stems.other.map((channel) => channel.length),
            vocals: section.stems.vocals.map((channel) => channel.length),
          },
        })),
      }),
    };

    return () => {
      delete window.__SONICLAB_E2E__;
    };
  }, []);

  async function handleAudioLoaded(file: File) {
    const importId = ++activeImport.current;
    cancelCurrentJob.current?.();
    cancelCurrentJob.current = null;
    cancelCurrentAnalysis.current?.();
    cancelCurrentAnalysis.current = null;
    audioEngine.stop();
    audioEngine.clearPreparedBuffers();
    resetClips();
    setImportedAudio(file);
    setProjectStatus("separating");
    setProcessingMessage("Uploading audio…");
    setProcessingProgress(null);
    const controller = new AbortController();
    cancelCurrentJob.current = () => controller.abort();
    void (async () => {
      const audio = await getAudioContext().decodeAudioData(await file.arrayBuffer());
      if (activeImport.current !== importId || controller.signal.aborted) return;
      return startBackendSeparationFromFile(file, audio, {
      onProgress: (event) => {
        if (activeImport.current !== importId) return;
        const stage = event.stage ?? event.event ?? event.status ?? "Processing";
        const progress = typeof event.progress === "number" && Number.isFinite(event.progress)
          ? Math.max(0, Math.min(100, event.progress))
          : null;
        setProcessingProgress(progress);
        setProcessingMessage(`${stage}${event.message ? ` · ${event.message}` : ""}`);
      },
      onStemCompleted: (stem) => {
        if (activeImport.current !== importId) return;
        setProcessingMessage(`${stem.toUpperCase()} stem added to the arrangement.`);
      },
      onError: (error) => {
        if (activeImport.current !== importId || controller.signal.aborted) return;
        setProcessingMessage(error.message);
        setProcessingProgress(null);
        setProjectError(error.message);
      },
      onComplete: () => {
        if (activeImport.current !== importId) return;
        setProcessingMessage("Full stems are ready. Detecting the whole-song drum timeline…");
        setProcessingProgress(100);
        cancelCurrentJob.current = null;
        const completedSections = Object.values(getProjectState().completedSections)
          .sort((left, right) => left.startSample - right.startSample);
        const sourceSampleRate = completedSections[0]?.sampleRate;
        const sourceFrameCount = completedSections.reduce(
          (end, section) => Math.max(end, section.endSample), 0,
        );
        if (!sourceSampleRate || sourceFrameCount <= 0) {
          setProcessingMessage("Stems are ready, but source timeline metadata is unavailable for beat detection.");
          return;
        }
        try {
          const fullSource = completedSections.find((section) =>
            section.startSample === 0 &&
            section.endSample === sourceFrameCount &&
            section.sampleRate === sourceSampleRate);
          const drumChannels = fullSource?.stems.drums;
          if (!drumChannels?.length || drumChannels.some((channel) => channel.length !== sourceFrameCount)) {
            const message = "Cannot split tracks: the full-length drums stem does not match the parent sample timeline.";
            setProcessingMessage(message);
            setProjectError(message);
            return;
          }
          cancelCurrentAnalysis.current = detectAudioTimeline(drumChannels, sourceSampleRate, 4, {
            onStatus: (_stage, message) => {
              if (activeImport.current === importId && !controller.signal.aborted) {
                setProcessingMessage(`Stems ready · ${message}`);
              }
            },
            onComplete: (analysis) => {
              cancelCurrentAnalysis.current = null;
              if (activeImport.current !== importId || controller.signal.aborted) return;
              try {
                setClientAnalysisTimeline(analysis, sourceSampleRate, sourceFrameCount);
                setProcessingMessage("Beat analysis complete. Preparing synchronized stem sections…");
                void segmentLoadedStemsAtDownbeats(
                  getProjectState().masterTimeline?.downbeatSamples ??
                    analysis.downbeats.map((time) => Math.round(time * sourceSampleRate)),
                  sourceSampleRate,
                  sourceFrameCount,
                ).then(() => {
                  if (activeImport.current === importId && !controller.signal.aborted) {
                    setProcessingMessage("Drum timeline verified. All stem tracks were split on the same parent sample frames.");
                  }
                }).catch((error: unknown) => {
                  if (activeImport.current === importId && !controller.signal.aborted) {
                    const message = `Drum timeline is ready, but synchronized sections could not be prepared: ${error instanceof Error ? error.message : String(error)}`;
                    setProcessingMessage(message);
                    setProjectError(message);
                  }
                });
              } catch (error) {
                const message = `Drum markers could not be mapped to the parent sample clock: ${error instanceof Error ? error.message : String(error)}`;
                setProcessingMessage(message);
                setProjectError(message);
              }
            },
            onError: (message) => {
              cancelCurrentAnalysis.current = null;
              if (activeImport.current !== importId || controller.signal.aborted) return;
              const detail = `Whole-song drum detection failed; no stem tracks were segmented: ${message}`;
              setProcessingMessage(detail);
              setProjectError(detail);
            },
          });
        } catch (error) {
          const message = `Whole-song drum detection could not start: ${error instanceof Error ? error.message : String(error)}`;
          setProcessingMessage(message);
          setProjectError(message);
        }
      },
      }, controller.signal);
    })().then((handle) => {
      if (!handle) return;
      if (activeImport.current !== importId || controller.signal.aborted) {
        handle.close();
        return;
      }
      cancelCurrentJob.current = () => {
        controller.abort();
        handle.close();
      };
      setProcessingMessage(`Processing job ${handle.jobId}`);
    }).catch((error: unknown) => {
      if (activeImport.current !== importId || controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      setProcessingMessage(message);
      setProcessingProgress(null);
      setProjectError(message);
    });
  }

  return (
    <div className="app-shell">
      <SongCanvas processingMessage={processingMessage} processingProgress={processingProgress} />

      {!project.file && (
        <div className="app-shell__import-overlay">
          <AudioImportScreen
            onAudioLoaded={handleAudioLoaded}
          />
        </div>
      )}
    </div>
  );
}
