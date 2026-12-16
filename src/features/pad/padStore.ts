import { useSyncExternalStore } from "react";

import { addPadCopies, clonePadClip, getClipState, removePadCopies, type AudioClip } from "../../stores/clip.store";
import type { CarriedClip } from "./padLayout";

export type PadClip = CarriedClip & {
  id: string;
  lane: number;
  column: number;
};

type PadState = {
  open: boolean;
  dragging: boolean;
  clips: PadClip[];
  ghost: { x: number; y: number; clips: CarriedClip[] } | null;
};

let state: PadState = {
  open: true,
  dragging: false,
  clips: [],
  ghost: null,
};

let nextId = 1;
let dragClick = false;

type Listener = () => void;
const listeners = new Set<Listener>();

function emit() {
  listeners.forEach((listener) => listener());
}

function update(partial: Partial<PadState>) {
  state = { ...state, ...partial };
  emit();
}

export function getPadState() {
  return state;
}

export function subscribePad(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePadState() {
  return useSyncExternalStore(subscribePad, getPadState, getPadState);
}

export function openPad() {
  if (!state.open) update({ open: true });
}

export function closePad() {
  if (state.dragging || !state.open) return;
  update({ open: false });
}

export function togglePad() {
  update({ open: !state.open });
}

export function setPadDrag(dragging: boolean, ghost: PadState["ghost"]) {
  update({ dragging, ghost, open: dragging ? true : state.open });
}

/** Drop copies onto the pad. Returns the pad-copy ids that were replaced, so playback can stop. */
export function dropOnPad(placed: Array<Omit<PadClip, "id">>) {
  const occupied = new Set(placed.map((clip) => `${clip.lane}:${clip.column}`));
  const removed = state.clips.filter((clip) => occupied.has(`${clip.lane}:${clip.column}`));
  const retired = removePadCopies(removed.map((clip) => clip.sourceClipId));
  const clips = state.clips.filter((clip) => !occupied.has(`${clip.lane}:${clip.column}`));
  const copies: AudioClip[] = [];
  for (const clip of placed) {
    const source = getClipState().clips[clip.sourceClipId];
    if (!source) continue;
    const copy = clonePadClip(source);
    copies.push(copy);
    clips.push({ ...clip, sourceClipId: copy.id, id: `pad-${nextId++}` });
  }
  addPadCopies(copies);
  update({ clips, dragging: false, ghost: null, open: true });
  return retired;
}

export function cancelPadDrag() {
  update({ dragging: false, ghost: null, open: false });
}

export function markPadDragClick() {
  dragClick = true;
}

/** A finished drag must not also change the canvas selection. */
export function consumePadDragClick() {
  const consumed = dragClick;
  dragClick = false;
  return consumed;
}
