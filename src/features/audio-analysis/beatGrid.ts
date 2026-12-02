import type { StemName } from "../stem-separation/chunkEngine";

export type BeatGridEvent = {
  timeSeconds: number;
  samplePosition: number;
  beatNumberInBar?: number;
};

export type BeatGrid = {
  schemaVersion: 1;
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
    inputStem: "drums";
    bpm: number | null;
    beatsPerBar: number;
    beats: BeatGridEvent[];
    downbeats: BeatGridEvent[];
    metadata: unknown;
  };
};
