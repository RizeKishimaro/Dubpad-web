import { useEffect, type RefObject } from "react";

import type { StemName } from "../../stem-separation/chunkEngine";
import { getClipState } from "../../../stores/clip.store";
import { getProjectState } from "../../../stores/project.store";
import {
  boxSelection,
  clearAllBarSelections,
  getBarSelectionState,
  isMacPlatform,
  isSelectModifierPressed,
  piecesCoveredByBox,
  readPlatform,
  replaceStemSelection,
  type SelectionPiece,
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

/** A rectangle measured from the arrangement grid's top-left corner. */
export type GridBox = { left: number; right: number; top: number; bottom: number };

/**
 * Whether the drag box has reached a stem column. A column covers
 * [left, right) across, so a box that only touches its right edge (the start
 * of the gap) hasn't reached it.
 */
export function boxReachesColumn(column: GridBox, box: GridBox) {
  return (
    box.left < column.right && box.right >= column.left &&
    box.top < column.bottom && box.bottom >= column.top
  );
}

/**
 * Lock-on for a drag that started beside the columns: the column the box
 * reached first, which is the one nearest the start point among those it
 * reaches. Null while it reaches none.
 */
export function firstColumnReached(columns: readonly GridBox[], box: GridBox, startX: number) {
  let nearest: number | null = null;
  let nearestDistance = Infinity;

  for (let index = 0; index < columns.length; index++) {
    const column = columns[index];
    if (!boxReachesColumn(column, box)) continue;

    const distance = startX < column.left
      ? column.left - startX
      : startX >= column.right ? startX - column.right + 1 : 0;

    if (distance < nearestDistance) {
      nearest = index;
      nearestDistance = distance;
    }
  }

  return nearest;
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
  /**
   * The stem column this drag selects in: the one the press started in, or,
   * for a press beside the columns, the first one the box reaches. Null until
   * then.
   */
  column: HTMLElement | null;
  stem: StemName | null;
  /** Cmd (Mac) or Ctrl (Windows, Linux) was held at the press. */
  modifier: boolean;
  /**
   * A Cmd/Ctrl drag changes the stem's selection: what was selected there
   * when the drag reached the column. Empty for a plain drag.
   */
  kept: string[];
  dragging: boolean;
  frame: number | null;
};

/**
 * Group play: select bars by dragging a box from the empty grid.
 *
 * - A plain drag makes a new selection in its column. A Cmd (Mac) or Ctrl
 *   (Windows, Linux) drag adds the bars it covers that weren't selected and
 *   takes out those that were, like Cmd/Ctrl+Click on each.
 * - The drag box only selects bars in one stem column: the one the press
 *   started in, or for a press beside the columns (a gap, the margins, the
 *   row numbers), the first column the box reaches. It locks onto that
 *   column and never selects in another one.
 * - Presses on a tile or a button are left alone.
 * - A plain click on the empty grid clears every stem's selection.
 * - Dragging past the visible top or bottom scrolls the arrangement.
 *
 * The box element lives inside the arrangement grid and is moved directly,
 * so dragging doesn't re-render the grid on every pointer move.
 */
/**
 * The bars and pieces of the selectable rows of a stem column, with where each
 * sits across its row (a cut piece covers only part of it).
 */
function selectablePieces(stem: StemName, rowElements: readonly HTMLElement[]): SelectionPiece[] {
  const rowBySection = new Map<string, number>();
  rowElements.forEach((row, index) => {
    if (row.dataset.selectable === "true" && row.dataset.sectionId) {
      rowBySection.set(row.dataset.sectionId, index);
    }
  });

  const sections = getProjectState().completedSections;
  const pieces: SelectionPiece[] = [];
  for (const clip of Object.values(getClipState().clips)) {
    if (!clip.active || clip.padCopy || clip.stem !== stem) continue;
    const row = rowBySection.get(clip.sectionId);
    const section = sections[clip.sectionId];
    if (row === undefined || !section) continue;
    const length = section.endTime - section.startTime;
    if (length <= 0) continue;
    pieces.push({
      clipId: clip.id,
      row,
      left: (clip.startTime - section.startTime) / length,
      right: (clip.endTime - section.startTime) / length,
    });
  }
  return pieces;
}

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

    const measureColumn = (column: HTMLElement, gridRect: DOMRect): GridBox => {
      const rect = column.getBoundingClientRect();

      return {
        left: rect.left - gridRect.left,
        right: rect.right - gridRect.left,
        top: rect.top - gridRect.top,
        bottom: rect.bottom - gridRect.top,
      };
    };

    const updateBoxAndSelection = () => {
      const box = boxRef.current;
      const grid = getGrid();
      if (!drag?.dragging || !box || !grid) return;

      const gridRect = grid.getBoundingClientRect();
      const x = drag.lastClientX - gridRect.left;
      const y = drag.lastClientY - gridRect.top;
      const dragBox: GridBox = {
        left: Math.min(drag.startX, x),
        right: Math.max(drag.startX, x),
        top: Math.min(drag.startY, y),
        bottom: Math.max(drag.startY, y),
      };

      box.style.left = `${Math.round(dragBox.left)}px`;
      box.style.top = `${Math.round(dragBox.top)}px`;
      box.style.width = `${Math.round(dragBox.right - dragBox.left)}px`;
      box.style.height = `${Math.round(dragBox.bottom - dragBox.top)}px`;
      box.hidden = false;

      if (!drag.column) {
        // Started beside the columns: lock onto the first column the box reaches.
        const columns = Array.from(grid.querySelectorAll<HTMLElement>(".arrangement-track[data-stem]"));
        const reached = firstColumnReached(
          columns.map((column) => measureColumn(column, gridRect)),
          dragBox,
          drag.startX,
        );
        if (reached === null) return;

        drag.column = columns[reached];
        drag.stem = (drag.column.dataset.stem as StemName | undefined) ?? null;
        if (drag.stem && drag.modifier) drag.kept = [...getBarSelectionState()[drag.stem]];
      }

      if (!drag.stem) return;

      const column = measureColumn(drag.column, gridRect);
      // Once locked, the box only ever selects in this column. If it's pulled
      // back off the column, it covers no bars there.
      if (!boxReachesColumn(column, dragBox)) {
        replaceStemSelection(drag.stem, drag.kept);
        return;
      }

      const rowElements = Array.from(drag.column.children).filter(
        (element): element is HTMLElement =>
          element instanceof HTMLElement && element.classList.contains("arrangement-row"),
      );
      const rowHeight = rowElements[0]?.offsetHeight || ROW_HEIGHT_PX;

      replaceStemSelection(
        drag.stem,
        boxSelection(drag.kept, piecesCoveredByBox(
          selectablePieces(drag.stem, rowElements),
          {
            left: dragBox.left - column.left,
            right: dragBox.right - column.left,
            top: dragBox.top - column.top,
            bottom: dragBox.bottom - column.top,
          },
          rowHeight,
          column.right - column.left,
        )),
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
      const stem = (column?.dataset.stem as StemName | undefined) ?? null;
      const modifier = isSelectModifierPressed(event, isMac);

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
        stem,
        modifier,
        kept: stem && modifier ? [...getBarSelectionState()[stem]] : [],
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
        drag.frame = requestAnimationFrame(autoScroll);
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
