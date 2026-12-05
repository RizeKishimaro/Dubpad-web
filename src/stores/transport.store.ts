

import { useSyncExternalStore } from "react";

export type PlaybackMode = "arrangement" | "clip" | null;

export type TransportState = {
  isPlaying: boolean;
  isBuffering: boolean;
  isPaused: boolean;
  currentTime: number;
  duration: number;
  mode: PlaybackMode;
  activeClipId: string | null;
  playingClipIds: string[];
};

const initialState: TransportState = {
  isPlaying: false,
  isBuffering: false,
  isPaused: false,
  currentTime: 0,
  duration: 0,
  mode: null,
  activeClipId: null,
  playingClipIds: [],
};

let state = initialState;
const listeners = new Set<() => void>();
const frameListeners = new Set<() => void>();
const frameRenderers = new Set<(position: number) => void>();
let framePosition = 0;

// Keep the visual clock smooth for direct DOM renderers, but avoid forcing
// React subscribers through a full render at the display's 60/120 Hz rate.
const REACT_FRAME_NOTIFICATION_INTERVAL_MS = 1000 / 15;
let lastReactFrameNotificationAt = 0;

function publishFrame(position: number, notifyReactImmediately = false) {
  framePosition = position;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (
    notifyReactImmediately ||
    now - lastReactFrameNotificationAt >= REACT_FRAME_NOTIFICATION_INTERVAL_MS
  ) {
    lastReactFrameNotificationAt = now;
    frameListeners.forEach(listener => listener());
  }
  // High-frequency visuals can subscribe here without triggering React renders.
  frameRenderers.forEach(render => render(position));
}

function emit() {
  listeners.forEach(listener => listener());
}

export function getTransportState() {
  return state;
}

export function getTransportSnapshot() {
  return { ...state, currentTime: framePosition };
}

export function subscribeTransport(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTransportStore() {
  return useSyncExternalStore(
    subscribeTransport,
    getTransportState,
    getTransportState,
  );
}

export function updateTransport(
  partial: Partial<TransportState>,
) {
  state = { ...state, ...partial };
  if (partial.currentTime !== undefined) {
    publishFrame(partial.currentTime, true);
  }
  emit();
}

/** High-frequency visual clock. Audio playback itself remains driven by AudioContext. */
export function publishTransportFrame(position: number) {
  if (!Number.isFinite(position) || position === framePosition) return;
  publishFrame(position);
}

export function subscribeTransportFrames(listener: () => void) {
  frameListeners.add(listener);
  return () => frameListeners.delete(listener);
}

/** Direct DOM render callbacks for high-frequency visuals that should not rerender React. */
export function registerTransportFrameRenderer(render: (position: number) => void) {
  frameRenderers.add(render);
  render(framePosition);
  return () => frameRenderers.delete(render);
}

export function getTransportFramePosition() { return framePosition; }

export function useTransportPosition() {
  return useSyncExternalStore(
    subscribeTransportFrames,
    getTransportFramePosition,
    () => framePosition,
  );
}

export function resetTransport() {
  state = { ...initialState };
  publishFrame(0, true);
  emit();
}
