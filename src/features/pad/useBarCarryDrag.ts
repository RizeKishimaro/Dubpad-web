import { useEffect, type RefObject } from "react";

import { audioEngine } from "../audio-engine/AudioEngine";
import { getClipState } from "../../stores/clip.store";
import { getProjectState } from "../../stores/project.store";
import { getBarSelectionState } from "../../stores/selection.store";
import {
  cancelPadDrag,
  consumePadDragClick,
  dropOnPad,
  markPadDragClick,
  setPadDrag,
} from "./padStore";
import {
  carryClip,
  clipsToCarry,
  columnAt,
  laneAt,
  stackLanes,
  type CarriedClip,
} from "./padLayout";

const DRAG_THRESHOLD_PX = 4;

function sectionBounds(sectionId: string) {
  const project = getProjectState();
  const section = project.completedSections[sectionId]
    ?? project.sections.find((item) => item.id === sectionId);
  return {
    start: section?.startTime ?? 0,
    end: section?.endTime ?? 0,
  };
}

function carriedFrom(clipId: string): CarriedClip[] {
  const clips = clipsToCarry(clipId, getClipState().clips, getBarSelectionState());
  return clips.map((clip) => {
    const bounds = sectionBounds(clip.sectionId);
    return carryClip(clip, bounds.start, bounds.end);
  });
}

/**
 * Pick up a bar or a bar piece. The empty-grid selection drag is left alone.
 * The canvas clips are never removed.
 */
export function useBarCarryDrag(scrollRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    let press: {
      pointerId: number;
      clipId: string;
      startX: number;
      startY: number;
      dragging: boolean;
      clips: CarriedClip[];
    } | null = null;

    const moveGhost = (x: number, y: number) => {
      if (!press?.dragging) return;
      setPadDrag(true, { x, y, clips: press.clips });
    };

    const onPointerDown = (event: PointerEvent) => {
      if (press || event.pointerType !== "mouse" || event.button !== 0) return;
      if (!(event.target instanceof Element)) return;

      const tile = event.target.closest(".arrangement-clip");
      if (!tile || !scroller.contains(tile)) return;
      const clipId = tile.getAttribute("data-clip-id");
      if (!clipId) return;

      press = {
        pointerId: event.pointerId,
        clipId,
        startX: event.clientX,
        startY: event.clientY,
        dragging: false,
        clips: [],
      };
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.pointerId) return;

      if (!press.dragging) {
        const moved = Math.hypot(event.clientX - press.startX, event.clientY - press.startY);
        if (moved < DRAG_THRESHOLD_PX) return;
        press.clips = carriedFrom(press.clipId);
        if (press.clips.length === 0) {
          press = null;
          return;
        }
        press.dragging = true;
        markPadDragClick();
      }

      moveGhost(event.clientX, event.clientY);
    };

    const finish = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.pointerId) return;
      const active = press;
      press = null;
      if (!active.dragging) return;

      const frame = document.querySelector(".pad-panel.is-open .pad-panel__frame");
      const scroll = document.querySelector("[data-pad-scroll]");
      const frameRect = frame instanceof HTMLElement ? frame.getBoundingClientRect() : null;
      const scrollRect = scroll instanceof HTMLElement ? scroll.getBoundingClientRect() : null;
      const inside = frameRect
        && event.clientX >= frameRect.left
        && event.clientX <= frameRect.right
        && event.clientY >= frameRect.top
        && event.clientY <= frameRect.bottom;

      if (!inside || !scrollRect || !(scroll instanceof HTMLElement)) {
        cancelPadDrag();
        return;
      }

      const laneCount = Number(scroll.getAttribute("data-pad-lanes")) || undefined;
      const column = columnAt(event.clientX - scrollRect.left + scroll.scrollLeft);
      const lane = laneAt(event.clientY - scrollRect.top, laneCount);
      const lanes = stackLanes(active.clips.length, lane, laneCount);
      const retired = dropOnPad(active.clips.slice(0, lanes.length).map((clip, index) => ({
        ...clip,
        lane: lanes[index],
        column,
      })));
      for (const id of retired) audioEngine.pauseClip(id);
    };

    const cancel = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.pointerId) return;
      const wasDragging = press.dragging;
      press = null;
      if (wasDragging) cancelPadDrag();
    };

    const onClick = (event: MouseEvent) => {
      if (!consumePadDragClick()) return;
      event.preventDefault();
      event.stopPropagation();
    };

    scroller.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("click", onClick, true);

    return () => {
      press = null;
      scroller.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("click", onClick, true);
    };
  }, [scrollRef]);
}
