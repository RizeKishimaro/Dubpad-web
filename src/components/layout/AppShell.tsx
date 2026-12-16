import { useEffect, useRef, useState } from "react";
import {
  getClipState,
  registerSectionClips,
  resetClips,
  setClipStartTime,
  subscribeClips,
} from "../../stores/clip.store";

import { AudioImportScreen } from "../../features/audio-import/components/AudioImportScreen";
import { analyzeAudio, type AnalysisResult } from "../../features/audio-analysis/analysisClient";
import { fitGridOnDrums, loadBeatThis, loadDrumsStem, withBeatOneFrom, withDrumsGrid } from "../../features/audio-analysis/drumsStemGrid";
import { audioEngine } from "../../features/audio-engine/AudioEngine";
import { getAudioContext } from "../../features/audio-engine/AudioContextManager";
import { API_BASE_URL } from "../../lib/api";
import { loadSavedSeparation, segmentLoadedStemsAtDownbeats, startBackendSeparationFromFile, type BackendSeparationCallbacks } from "../../lib/backendSeparationClient";
import { beginSavedStemImport, saveBrowserAnalysis } from "../../lib/savedStemReuse";
import { getTransportSnapshot } from "../../stores/transport.store";
import type { SeparatedSection } from "../../features/stem-separation/separationScheduler";
import {
  setArrangementSections,
  setImportedAudio,
  setProjectStatus,
  setServerSaveStatus,
  setProjectError,
  getProjectState,
  setClientAnalysisTimeline,
  useProjectStoreSelector,
} from "../../stores/project.store";

import { SongCanvas } from "../../features/song-canvas/components/SongCanvas";
import { DubpadFooter } from "../../features/song-canvas/components/DubpadFooter";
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
      installRemoteSyntheticProject: (durationSeconds: number) => string[];
      installRemoteMultipartProject: (partCount: number, framesPerPart: number) => string[];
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

  // Remove the legacy auto-restore pointer on every app start.
  useEffect(() => {
    try { localStorage.removeItem("dubpad:last-server-project"); } catch { /* Storage may be unavailable. */ }
  }, []);

  // Protect an active session from accidental refresh or tab close.
  // The browser displays its own native confirmation dialog.
  useEffect(() => {
    if (!project.file) return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [project.file]);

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

    const installRemoteMultipartProject = (partCount: number, framesPerPart: number) => {
      audioEngine.stop();
      audioEngine.clearPreparedBuffers();
      resetClips();
      const sampleRate = getAudioContext().sampleRate;
      const parts = Math.max(1, Math.floor(partCount));
      const frames = Math.max(2, Math.floor(framesPerPart));
      const frameCount = parts * frames;
      const id = `e2e-remote-parts-${Math.random().toString(36).slice(2)}`;
      const stemNames = ["drums", "bass", "other", "vocals"] as const;
      const section: SeparatedSection = {
        id, index: 0, startBar: 1, endBar: 2,
        startSample: 0, endSample: frameCount, startTime: 0, endTime: frameCount / sampleRate,
        sampleRate,
        serverStems: Object.fromEntries(stemNames.map((stem) => [stem, {
          parts: Array.from({ length: parts }, (_, index) => ({
            url: `/e2e-audio/${stem}/part-${index}.wav?rate=${sampleRate}&frames=${frames}`,
            sampleRate,
            channels: 1,
            frames,
            startSample: index * frames,
            endSample: (index + 1) * frames,
            audioFormat: "wav" as const,
          })),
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
      installRemoteSyntheticProject,
      installRemoteMultipartProject,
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
    cancelCurrentAnalysis.current?.();
    cancelCurrentJob.current = null;
    cancelCurrentAnalysis.current = null;
    audioEngine.stop();
    audioEngine.clearPreparedBuffers();
    resetClips();
    setImportedAudio(file);
    setProjectStatus("separating");
    setProcessingMessage("Checking for saved stems…");
    setProcessingProgress(null);
    const controller = new AbortController();
    cancelCurrentJob.current = () => controller.abort();
    void (async () => {
      const audioContext = getAudioContext();
      const encodedBytes = file.size;
      const audio = await audioContext.decodeAudioData(await file.arrayBuffer());
      console.info("[DubPad timing] Browser source decoded", {
        importId,
        fileName: file.name,
        fileBytes: encodedBytes,
        fileType: file.type || "unknown",
        audioContextSampleRate: audioContext.sampleRate,
        decodedBufferSampleRate: audio.sampleRate,
        decodedBufferChannels: audio.numberOfChannels,
        decodedBufferFrames: audio.length,
        decodedBufferDurationSeconds: audio.duration,
        decodedBufferCalculatedDurationSeconds: audio.length / audio.sampleRate,
        sampleRateDifference: audio.sampleRate - audioContext.sampleRate,
      });
      if (activeImport.current !== importId || controller.signal.aborted) return;

      let browserAnalysis: AnalysisResult | null = null;
      let stemsReady = false;
      let finalized = false;
      let reuseActive = false;
      let settling = false;
      let analysisGeneration = 0;
      // Refit the grid on the drums stem, guided by Beat This!, before cutting bars (Trello nj6pfG1L).
      let drumsGridState: "idle" | "running" | "done" = "idle";
      const finalizeArrangement = (persistAnalysis = true) => {
        if (finalized || !browserAnalysis || !stemsReady ||
          activeImport.current !== importId || controller.signal.aborted) return;
        const analysis = browserAnalysis;
        if (drumsGridState !== "done" && analysis.finderBpm && analysis.finderDownbeats?.length) {
          if (drumsGridState === "running") return;
          drumsGridState = "running";
          void refitOnDrums(analysis, analysis.finderBpm, analysis.finderDownbeats, persistAnalysis);
          return;
        }
        try {
          const timingProject = getProjectState();
          const fullStemSection = Object.values(timingProject.completedSections).find((section) =>
            section.startSample === 0 && section.endSample === audio.length);
          console.info("[DubPad timing] Finalizing browser analysis against stem timeline", {
            importId,
            analysisDurationSeconds: analysis.duration,
            analysisSampleRate: audio.sampleRate,
            analysisFrames: audio.length,
            analysisCalculatedDurationSeconds: audio.length / audio.sampleRate,
            analysisBeatCount: analysis.beats.length,
            analysisDownbeatCount: analysis.downbeats.length,
            analysisBpm: analysis.bpm,
            analysisMeter: analysis.meter,
            firstBeatsSeconds: analysis.beats.slice(0, 12),
            lastBeatsSeconds: analysis.beats.slice(-12),
            firstDownbeatsSeconds: analysis.downbeats.slice(0, 12),
            lastDownbeatsSeconds: analysis.downbeats.slice(-12),
            beatIntervalsSeconds: analysis.beats.slice(1, 13).map((time, index) =>
              time - analysis.beats[index]),
            downbeatIntervalsSeconds: analysis.downbeats.slice(1, 13).map((time, index) =>
              time - analysis.downbeats[index]),
            analysisDurationDifferenceMs: (analysis.duration - audio.length / audio.sampleRate) * 1000,
            analysisMarkersAsSourceFrames: {
              firstBeats: analysis.beats.slice(0, 12).map((seconds) => Math.round(seconds * audio.sampleRate)),
              firstDownbeats: analysis.downbeats.slice(0, 12).map((seconds) => Math.round(seconds * audio.sampleRate)),
            },
            registeredFullStemSections: Object.values(timingProject.completedSections).map((section) => ({
              id: section.id,
              sampleRate: section.sampleRate,
              frames: section.endSample - section.startSample,
              durationSeconds: (section.endSample - section.startSample) / section.sampleRate,
              startSample: section.startSample,
              endSample: section.endSample,
            })),
            matchingFullStemSection: fullStemSection ? {
              sampleRate: fullStemSection.sampleRate,
              frames: fullStemSection.endSample,
              durationSeconds: fullStemSection.endSample / fullStemSection.sampleRate,
            } : null,
          });
          setClientAnalysisTimeline(analysis, audio.sampleRate, audio.length);
          const sections = segmentLoadedStemsAtDownbeats(analysis, audio.sampleRate, audio.length);
          finalized = true;
          cancelCurrentAnalysis.current = null;
          cancelCurrentJob.current = null;
          setProcessingProgress(100);
          setProcessingMessage(`Browser beat analysis complete · ${sections.length} synchronized sections created from shared source-frame boundaries.`);
          if (persistAnalysis) {
            const projectId = getProjectState().backendProjectId;
            if (!projectId) {
              console.warn("Could not save the beat analysis because the song has no project yet.");
            } else {
              void saveBrowserAnalysis(
                projectId,
                analysis,
                audio.sampleRate,
                audio.numberOfChannels,
                audio.length,
              ).catch((error: unknown) => {
                console.warn("Could not save the beat analysis.", error);
              });
            }
          }
          reuseActive = false;
        } catch (error) {
          if (reuseActive) throw error;
          const message = error instanceof Error ? error.message : String(error);
          setProcessingProgress(null);
          setProcessingMessage(message);
          setProjectError(message);
          controller.abort();
        }
      };

      const refitOnDrums = async (analysis: AnalysisResult, finderBpm: number, finderDownbeats: number[], persistAnalysis: boolean) => {
        let next = analysis;
        try {
          const fullSection = Object.values(getProjectState().completedSections).find((section) =>
            section.startSample === 0 && section.endSample === audio.length);
          setProcessingMessage("Lining the bars up with the drums stem…");
          const projectId = getProjectState().backendProjectId;
          const beatThisJob = projectId
            ? loadBeatThis(projectId, controller.signal).catch((error: unknown) => {
              if (!controller.signal.aborted) console.warn("Beat This! failed:", error);
              return null;
            })
            : Promise.resolve(null);
          const drums = fullSection ? await loadDrumsStem(fullSection, controller.signal) : null;
          const beatThis = await beatThisJob;
          if (!beatThis) {
            console.warn("No Beat This! result; keeping today's grid start and beat 1.");
          }
          if (!drums) {
            console.warn("No drums stem; keeping the full-mix grid.");
          } else if (activeImport.current === importId && !controller.signal.aborted) {
            const job = fitGridOnDrums(drums, finderBpm, finderDownbeats, beatThis?.beats);
            controller.signal.addEventListener("abort", job.cancel, { once: true });
            let grid = await job.result;
            if (grid && beatThis) grid = withBeatOneFrom(grid, beatThis.downbeats);
            if (grid) next = withDrumsGrid(analysis, grid);
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          console.warn("Drums-stem grid failed; keeping the full-mix grid.", error);
        }
        if (activeImport.current !== importId || controller.signal.aborted || browserAnalysis !== analysis) return;
        // Without the finder fields, a saved copy of this grid is reused as it is, not refitted.
        browserAnalysis = { ...next, finderBpm: undefined, finderDownbeats: undefined };
        drumsGridState = "done";
        try {
          finalizeArrangement(persistAnalysis);
        } catch (error) {
          if (reuseActive) void separateFresh(error).catch(showImportError);
        }
      };

      const showImportError = (error: unknown) => {
        if (activeImport.current !== importId || controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        setProcessingMessage(message);
        setProcessingProgress(null);
        setProjectError(message);
      };

      const startAnalysis = () => {
        const generation = ++analysisGeneration;
        setProcessingMessage("Analyzing original audio in browser worker…");
        cancelCurrentAnalysis.current = analyzeAudio(audio, audio.sampleRate, 4, {
          onStatus: (stage, message) => {
            if (generation !== analysisGeneration) return;
            if (activeImport.current !== importId || controller.signal.aborted) return;
            setProcessingMessage(`Browser analysis · ${stage}: ${message}`);
          },
          onComplete: (result) => {
            if (generation !== analysisGeneration) return;
            if (activeImport.current !== importId || controller.signal.aborted) return;
            browserAnalysis = result;
            try {
              finalizeArrangement(true);
            } catch (error) {
              if (reuseActive) void separateFresh(error).catch(showImportError);
            }
          },
          onError: (message) => {
            if (generation !== analysisGeneration) return;
            if (activeImport.current !== importId || controller.signal.aborted) return;
            if (reuseActive) {
              void separateFresh(new Error(message)).catch(showImportError);
              return;
            }
            cancelCurrentAnalysis.current = null;
            setProcessingProgress(null);
            setProcessingMessage(`Browser beat analysis failed: ${message}`);
            setProjectError(message);
            controller.abort();
            cancelCurrentJob.current?.();
          },
        });
      };

      const separationCallbacks: BackendSeparationCallbacks = {
        onProgress: (event) => {
          if (activeImport.current !== importId) return;
          const stage = event.stage ?? event.event ?? event.status ?? "Processing";
          const progress = typeof event.progress === "number" && Number.isFinite(event.progress)
            ? Math.max(0, Math.min(95, event.progress))
            : null;
          setProcessingProgress(progress);
          setProcessingMessage(`Backend separation · ${stage}${event.message ? ` · ${event.message}` : ""}`);
        },
        onStemCompleted: (stem, metadata) => {
          if (activeImport.current !== importId) return;
          const sourceStart = metadata?.source_sample_start;
          const sourceEnd = metadata?.source_sample_end;
          const frameRange = sourceStart !== undefined && sourceEnd !== undefined
            ? `source frames [${sourceStart}, ${sourceEnd})`
            : "source-frame metadata unavailable";
          const frameCount = metadata?.frame_count !== undefined ? `${metadata.frame_count} frames` : "frame count unavailable";
          setProcessingMessage(`${stem.toUpperCase()} stem ready (${frameCount}; ${frameRange}); browser analysis is running independently.`);
        },
        onError: (error) => {
          if (activeImport.current !== importId || controller.signal.aborted) return;
          cancelCurrentAnalysis.current?.();
          cancelCurrentAnalysis.current = null;
          setProcessingMessage(error.message);
          setProcessingProgress(null);
          setProjectError(error.message);
        },
        onComplete: () => {
          if (activeImport.current !== importId || controller.signal.aborted) return;
          stemsReady = true;
          setProcessingProgress((value) => Math.max(value ?? 0, 85));
          setProcessingMessage("Full-length stems loaded · waiting for browser beat/downbeat analysis.");
          finalizeArrangement(true);
        },
      };

      const separateFresh = async (reason?: unknown) => {
        if (settling) return;
        settling = true;
        if (reason !== undefined) console.warn("Saved stem reuse failed; separating again.", reason);
        reuseActive = false;
        if (activeImport.current !== importId || controller.signal.aborted) return;
        cancelCurrentAnalysis.current?.();
        cancelCurrentAnalysis.current = null;
        audioEngine.stop();
        audioEngine.clearPreparedBuffers();
        resetClips();
        setImportedAudio(file);
        setProjectStatus("separating");
        browserAnalysis = null;
        stemsReady = false;
        finalized = false;
        drumsGridState = "idle";
        setProcessingProgress(null);
        setProcessingMessage("Uploading audio…");
        startAnalysis();
        const handle = await startBackendSeparationFromFile(file, audio, separationCallbacks, controller.signal);
        if (activeImport.current !== importId || controller.signal.aborted) {
          handle.close();
          return;
        }
        cancelCurrentJob.current = () => {
          controller.abort();
          handle.close();
        };
        setProcessingMessage(`Processing job ${handle.jobId}`);
      };

      await beginSavedStemImport({
        file,
        sampleRate: audio.sampleRate,
        signal: controller.signal,
        loadJob: (job, signal) => loadSavedSeparation(job, signal),
        onReusedStems: (analysis) => {
          if (activeImport.current !== importId || controller.signal.aborted) return;
          reuseActive = true;
          stemsReady = true;
          setProcessingProgress(85);
          if (analysis) {
            browserAnalysis = analysis;
            finalizeArrangement(false);
            return;
          }
          setProcessingMessage("Saved stems loaded · analyzing the bars again.");
          startAnalysis();
        },
        separate: () => separateFresh(),
      });
    })().catch((error: unknown) => {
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

      <DubpadFooter />
    </div>
  );
}
