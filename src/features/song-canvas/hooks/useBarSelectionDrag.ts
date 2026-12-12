import { useEffect, type RefObject } from "react";

import type { StemName } from "../../stem-separation/chunkEngine";
import {
  barsCoveredByBox,
  clearAllBarSelections,
  isMacPlatform,
  isSelectModifierPressed,
  readPlatform,
  replaceStemSelection,
  type SelectionRow,
} from "../../../stores/selection.store";

/** A press only becomes a drag once the pointer has moved this far. */
const DRAG_THRESHOLD_PX = 4;
/** How close to the visible top or bottom edge a drag starts scrolling. */
const AUTO_SCROLL_EDGE_PX = 24;
/** Fastest auto-scroll, in pixels per frame. */
const AUTO_SCROLL_MAX_STEP_PX = 20;
/** Fallback row height if a row can't be measured (the 45px grid). */
const ROW_HEIGHT_PX = 45;

/**
 * How far to scroll this frame while dragging: negative scrolls up, positive
 * scrolls down, 0 inside the visible area. It speeds up the further the
 * pointer goes past the edge.
 */
export function autoScrollStep(
  pointerY: number,
  visibleTop: number,
  visibleBottom: number,
  edge = AUTO_SCROLL_EDGE_PX,
  maxStep = AUTO_SCROLL_MAX_STEP_PX,
) {
  const step = (depth: number) =>
    Math.min(maxStep, Math.ceil((depth * maxStep) / (2 * edge)));

  if (pointerY < visibleTop + edge) return -step(visibleTop + edge - pointerY);
  if (pointerY > visibleBottom - edge) return step(pointerY - (visibleBottom - edge));
  return 0;
}

type DragState = {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  /** Start point, measured from the arrangement grid's top-left corner. */
  startX: number;
  startY: number;
  lastClientX: number;
  lastClientY: number;
  /** The stem column the press started in, or null outside every column. */
  column: HTMLElement | null;
  stem: StemName | null;
  /** Cmd (Mac) or Ctrl (Windows, Linux) was held at the press. */
  modifier: boolean;
  dragging: boolean;
  frame: number | null;
};

/**
 * Group play: select bars by dragging a box from the empty grid.
 *
 * - The drag box only selects bars in the stem column where the press
 *   started; a press outside every column draws no box and selects nothing.
 * - Presses on a tile or a button are left alone.
 * - A plain click on the empty grid clears every stem's selection.
 * - Dragging past the visible top or bottom scrolls the arrangement.
 *
 * The box element lives inside the arrangement grid and is moved directly,
 * so dragging doesn't re-render the grid on every pointer move.
 */
export function useBarSelectionDrag({
  scrollRef,
  headerRef,
  boxRef,
}: {
  /** The scrolling arrangement area. */
  scrollRef: RefObject<HTMLElement | null>;
  /** The stem headers floating over the top of the scrolling area. */
  headerRef: RefObject<HTMLElement | null>;
  /** The drag box, a child of the arrangement grid. */
  boxRef: RefObject<HTMLElement | null>;
}) {
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    let drag: DragState | null = null;

    const getGrid = () => boxRef.current?.parentElement ?? null;

    const findColumn = (clientX: number, clientY: number) => {
      const grid = getGrid();
      if (!grid) return null;

      for (const column of grid.querySelectorAll<HTMLElement>(".arrangement-track[data-stem]")) {
        const rect = column.getBoundingClientRect();
        if (
          clientX >= rect.left && clientX < rect.right &&
          clientY >= rect.top && clientY < rect.bottom
        ) return column;
      }

      return null;
    };

    // The part of the scrolling area where bars can be seen: below the stem
    // headers and above the footer bar, which both float over it.
    const getVisibleBounds = () => {
      const rect = scroller.getBoundingClientRect();
      const header = headerRef.current?.getBoundingClientRect();
      const footer = scroller.ownerDocument
        .querySelector(".dubpad-footer")
        ?.getBoundingClientRect();

      return {
        top: header && header.height > 0 ? Math.max(rect.top, header.bottom) : rect.top,
        bottom: footer && footer.height > 0 ? Math.min(rect.bottom, footer.top) : rect.bottom,
      };
    };

    const updateBoxAndSelection = () => {
      const box = boxRef.current;
      const grid = getGrid();
      if (!drag?.dragging || !drag.column || !drag.stem || !box || !grid) return;

      const gridRect = grid.getBoundingClientRect();
      const x = drag.lastClientX - gridRect.left;
      const y = drag.lastClientY - gridRect.top;
      const top = Math.min(drag.startY, y);
      const bottom = Math.max(drag.startY, y);
      const left = Math.min(drag.startX, x);

      box.style.left = `${Math.round(left)}px`;
      box.style.top = `${Math.round(top)}px`;
      box.style.width = `${Math.round(Math.abs(x - drag.startX))}px`;
      box.style.height = `${Math.round(bottom - top)}px`;
      box.hidden = false;

      const rowElements = Array.from(drag.column.children).filter(
        (element): element is HTMLElement =>
          element instanceof HTMLElement && element.classList.contains("arrangement-row"),
      );
      const rows: SelectionRow[] = rowElements.map((row) => ({
        sectionId: row.dataset.sectionId ?? null,
        selectable: row.dataset.selectable === "true",
      }));
      const rowHeight = rowElements[0]?.offsetHeight || ROW_HEIGHT_PX;
      const columnTop = drag.column.getBoundingClientRect().top - gridRect.top;

      replaceStemSelection(
        drag.stem,
        barsCoveredByBox(rows, top - columnTop, bottom - columnTop, rowHeight),
      );
    };

    const autoScroll = () => {
      if (!drag?.dragging) return;

      const { top, bottom } = getVisibleBounds();
      const step = autoScrollStep(drag.lastClientY, top, bottom);
      // Scrolling fires a scroll event, which moves the box and selection.
      if (step !== 0) scroller.scrollTop += step;

      drag.frame = requestAnimationFrame(autoScroll);
    };

    const endDrag = () => {
      if (!drag) return;

      const { frame, pointerId } = drag;
      drag = null;

      if (frame !== null) cancelAnimationFrame(frame);
      if (boxRef.current) boxRef.current.hidden = true;
      if (scroller.hasPointerCapture(pointerId)) scroller.releasePointerCapture(pointerId);
    };

    const onPointerDown = (event: PointerEvent) => {
      // Desktop mouse only; phones and tablets are a later iteration.
      if (drag || event.pointerType !== "mouse" || event.button !== 0) return;
      if (!(event.target instanceof Element)) return;
      // Tiles keep their own clicks and buttons; dragging from a bar is kept
      // for the Pad.
      if (event.target.closest(".arrangement-clip, button")) return;

      const isMac = isMacPlatform(readPlatform());
      // On a Mac, Ctrl+Click is a right-click.
      if (isMac && event.ctrlKey) return;

      const grid = getGrid();
      if (!grid) return;

      const gridRect = grid.getBoundingClientRect();
      const column = findColumn(event.clientX, event.clientY);

      // Keep the press from selecting text while dragging.
      event.preventDefault();
      scroller.setPointerCapture(event.pointerId);

      drag = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startX: event.clientX - gridRect.left,
        startY: event.clientY - gridRect.top,
        lastClientX: event.clientX,
        lastClientY: event.clientY,
        column,
        stem: (column?.dataset.stem as StemName | undefined) ?? null,
        modifier: isSelectModifierPressed(event, isMac),
        dragging: false,
        frame: null,
      };
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return;

      drag.lastClientX = event.clientX;
      drag.lastClientY = event.clientY;

      if (!drag.dragging) {
        const moved = Math.hypot(
          event.clientX - drag.startClientX,
          event.clientY - drag.startClientY,
        );
        // A press that doesn't move isn't a drag.
        if (moved < DRAG_THRESHOLD_PX) return;

        drag.dragging = true;
        if (drag.column) drag.frame = requestAnimationFrame(autoScroll);
      }

      updateBoxAndSelection();
    };

    const onPointerUp = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return;

      const isPlainClick = !drag.dragging && !drag.modifier;
      endDrag();

      if (isPlainClick) clearAllBarSelections();
    };

    const onScroll = () => {
      if (drag?.dragging) updateBoxAndSelection();
    };

    scroller.addEventListener("pointerdown", onPointerDown);
    scroller.addEventListener("pointermove", onPointerMove);
    scroller.addEventListener("pointerup", onPointerUp);
    scroller.addEventListener("pointercancel", endDrag);
    scroller.addEventListener("lostpointercapture", endDrag);
    scroller.addEventListener("scroll", onScroll);

    return () => {
      endDrag();
      scroller.removeEventListener("pointerdown", onPointerDown);
      scroller.removeEventListener("pointermove", onPointerMove);
      scroller.removeEventListener("pointerup", onPointerUp);
      scroller.removeEventListener("pointercancel", endDrag);
      scroller.removeEventListener("lostpointercapture", endDrag);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [scrollRef, headerRef, boxRef]);
}
