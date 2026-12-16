import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import { audioEngine } from "../audio-engine/AudioEngine";
import { SectionClip } from "../song-canvas/components/ArrangementGrid";
import { useClipStore, type AudioClip } from "../../stores/clip.store";
import { useProjectStore } from "../../stores/project.store";
import { useTransportStore } from "../../stores/transport.store";
import {
  columnAt,
  laneAt,
  PAD_COLUMN,
  PAD_COLUMNS,
  PAD_LANE,
  PAD_LANES,
  PAD_STRIP,
  type CarriedClip,
} from "./padLayout";
import { cancelPadDrag, closePad, getPadState, markPadDragClick, movePadClip, setPadDrag, togglePad, usePadState, type PadClip } from "./padStore";

import "./PadPanel.css";

type PadFrame = {
  top: number;
  height: number;
  left: number;
  width: number;
  lanes: number;
  firstRow: number;
  laneHeight: number;
};

export function PadPanel() {
  const pad = usePadState();
  const scrollRef = useRef<HTMLDivElement>(null);
  const frame = usePadFrame(pad.open);
  useDismissPad(pad.open);
  usePadRearrange(scrollRef, Boolean(pad.open && frame));

  return (
    <div
      className={`pad-panel${pad.open ? " is-open" : ""}`}
      style={pad.open && frame ? {
        top: frame.top,
        left: frame.left,
        width: frame.width,
        height: frame.height,
        bottom: "auto",
      } : undefined}
    >
      <button
        type="button"
        className="pad-panel__tab"
        aria-label={pad.open ? "Dismiss canvas" : "Show canvas"}
        onClick={() => togglePad()}
      >
        <span>Canvas</span>
        <svg className="pad-panel__chevron" viewBox="0 0 10 6" aria-hidden="true">
          <path d="M1 1l4 4 4-4" />
        </svg>
      </button>

      {pad.open && frame && (
        <div
          className="pad-panel__frame"
          style={{
            "--pad-lanes": frame.lanes,
            "--pad-lane-height": `${frame.laneHeight}px`,
          } as CSSProperties}
        >
          <div className="pad-panel__numbers" aria-hidden="true">
            {Array.from({ length: frame.lanes }, (_, index) => (
              <span key={index}>{String(frame.firstRow + index).padStart(2, "0")}</span>
            ))}
          </div>
          <div
            ref={scrollRef}
            className="pad-panel__scroll"
            data-pad-scroll
            data-pad-lanes={frame.lanes}
          >
            <div
              className="pad-panel__grid"
              data-pad-grid
              style={{ width: PAD_STRIP + PAD_COLUMNS * PAD_COLUMN }}
            >
              {pad.clips.map((clip) => (
                <PadTile key={clip.id} clip={clip} lifted={pad.ghost?.liftedId === clip.id} />
              ))}
            </div>
          </div>
          <PadScrollbar scrollRef={scrollRef} />
        </div>
      )}

      {pad.ghost && <PadGhost clips={pad.ghost.clips} x={pad.ghost.x} y={pad.ghost.y} />}
    </div>
  );
}

/** Sit the pad on the canvas grid lines, from a row boundary down to the footer. */
function usePadFrame(open: boolean) {
  const [frame, setFrame] = useState<PadFrame | null>(null);

  useLayoutEffect(() => {
    if (!open) return;

    const measure = () => {
      const grid = document.querySelector(".arrangement-grid");
      const scroll = document.querySelector(".arrangement-scroll");
      const footer = document.querySelector(".dubpad-footer");
      if (!(grid instanceof HTMLElement) || !(scroll instanceof HTMLElement) || !(footer instanceof HTMLElement)) return;

      const scrollRect = scroll.getBoundingClientRect();
      const gridRect = grid.getBoundingClientRect();
      const footerTop = footer.getBoundingClientRect().top;
      const footerLocal = footerTop - scrollRect.top + scroll.scrollTop;
      const laneBottomLocal = Math.floor(footerLocal / PAD_LANE) * PAD_LANE;
      const laneBottom = scrollRect.top + laneBottomLocal - scroll.scrollTop;
      const headerBottom = scrollRect.top + 90;
      const lanes = Math.max(1, Math.min(PAD_LANES, Math.floor((laneBottom - headerBottom) / PAD_LANE)));
      const top = laneBottom - lanes * PAD_LANE;

      setFrame({
        top,
        height: Math.max(lanes * PAD_LANE, footerTop - top),
        left: gridRect.left,
        width: gridRect.width,
        lanes,
        firstRow: Math.max(1, Math.round((top - gridRect.top) / PAD_LANE) + 1),
        laneHeight: lanes * PAD_LANE,
      });
    };

    measure();
    const scroll = document.querySelector(".arrangement-scroll");
    scroll?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    return () => {
      scroll?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [open]);

  return frame;
}

/** Stay open until a click lands outside the song canvas, or the bottom Canvas button is pressed. */
function useDismissPad(open: boolean) {
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      if (getPadState().dragging) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".pad-panel, .arrangement-grid, .song-canvas__tracks")) return;
      closePad();
    };

    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [open]);
}

const DRAG_THRESHOLD_PX = 4;

/** Drag a bar that is already on the pad onto another cell. */
function usePadRearrange(scrollRef: RefObject<HTMLDivElement | null>, enabled: boolean) {
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!enabled || !scroller) return;

    let press: {
      pointerId: number;
      padId: string;
      startX: number;
      startY: number;
      dragging: boolean;
      clip: PadClip;
    } | null = null;

    const onPointerDown = (event: PointerEvent) => {
      if (press || event.button !== 0) return;
      if (!(event.target instanceof Element)) return;
      const tile = event.target.closest(".pad-clip");
      if (!(tile instanceof HTMLElement) || !scroller.contains(tile)) return;
      const padId = tile.dataset.padId;
      const clip = padId ? getPadState().clips.find((item) => item.id === padId) : undefined;
      if (!clip) return;
      press = {
        pointerId: event.pointerId,
        padId: clip.id,
        startX: event.clientX,
        startY: event.clientY,
        dragging: false,
        clip,
      };
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.pointerId) return;
      if (!press.dragging) {
        if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) < DRAG_THRESHOLD_PX) return;
        press.dragging = true;
        markPadDragClick();
      }
      setPadDrag(true, { x: event.clientX, y: event.clientY, clips: [press.clip], liftedId: press.padId });
    };

    const finish = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.pointerId) return;
      const active = press;
      press = null;
      if (!active.dragging) return;

      const rect = scroller.getBoundingClientRect();
      const inside = event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom;
      if (!inside) {
        cancelPadDrag();
        return;
      }
      const laneCount = Number(scroller.getAttribute("data-pad-lanes")) || undefined;
      const column = columnAt(event.clientX - rect.left + scroller.scrollLeft);
      const lane = laneAt(event.clientY - rect.top, laneCount);
      const retired = movePadClip(active.padId, lane, column);
      for (const id of retired) audioEngine.pauseClip(id);
    };

    const cancel = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.pointerId) return;
      const wasDragging = press.dragging;
      press = null;
      if (wasDragging) cancelPadDrag();
    };

    scroller.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    return () => {
      scroller.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
    };
  }, [scrollRef, enabled]);
}

function activeLeaves(id: string, clips: Readonly<Record<string, AudioClip>>): AudioClip[] {
  const clip = clips[id];
  if (!clip?.padCopy) return [];
  if (clip.active) return [clip];
  return clip.childClipIds.flatMap((childId) => activeLeaves(childId, clips));
}

function PadTile({ clip, lifted }: { clip: PadClip; lifted: boolean }) {
  const clips = useClipStore().clips;
  const root = clips[clip.sourceClipId];
  if (!root || lifted) return null;
  const leaves = activeLeaves(root.id, clips);
  const span = Math.max(0.0001, root.endTime - root.startTime);
  const columnLeft = PAD_STRIP + clip.column * PAD_COLUMN;

  return (
    <>
      {leaves.map((leaf) => {
        const offset = (leaf.startTime - root.startTime) / span;
        const fraction = Math.max(0, (leaf.endTime - leaf.startTime) / span);
        return (
          <CanvasBar
            key={leaf.id}
            clip={leaf}
            padId={clip.id}
            className="pad-clip"
            style={{
              left: columnLeft + offset * PAD_COLUMN + 1,
              top: clip.lane * PAD_LANE + 1,
              width: Math.max(8, fraction * PAD_COLUMN - 1),
              height: PAD_LANE - 1,
            }}
          />
        );
      })}
    </>
  );
}

function PadScrollbar({
  scrollRef,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const [metrics, setMetrics] = useState({ left: 0, width: 77 });

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const sync = () => {
      const track = Math.max(1, el.clientWidth - 49);
      const width = Math.max(48, (el.clientWidth / el.scrollWidth) * track);
      const max = el.scrollWidth - el.clientWidth;
      const left = max <= 0 ? 0 : (el.scrollLeft / max) * (track - width);
      setMetrics({ left, width });
    };

    sync();
    el.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);
    return () => {
      el.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, [scrollRef]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    const track = event.currentTarget;
    if (!el) return;
    event.preventDefault();

    const move = (ev: PointerEvent) => {
      const rect = track.getBoundingClientRect();
      const ratio = rect.width <= 0 ? 0 : (ev.clientX - rect.left - metrics.width / 2) / rect.width;
      const max = el.scrollWidth - el.clientWidth;
      el.scrollLeft = Math.min(1, Math.max(0, ratio)) * max;
    };

    move(event.nativeEvent);
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div className="pad-panel__bar" onPointerDown={onPointerDown}>
      <div
        className="pad-panel__thumb"
        style={{ width: metrics.width, transform: `translateX(${metrics.left}px)` }}
      />
    </div>
  );
}

function PadGhost({ clips, x, y }: { clips: CarriedClip[]; x: number; y: number }) {
  const stored = useClipStore().clips;
  return (
    <div className="pad-ghost" style={{ left: x + 14, top: y + 14 }}>
      {clips.map((clip) => {
        const leaf = stored[clip.sourceClipId];
        if (!leaf) return null;
        return (
          <CanvasBar
            key={clip.sourceClipId}
            clip={leaf}
            className="pad-ghost__clip"
            style={{ width: Math.max(44, clip.fraction * PAD_COLUMN - 1), height: PAD_LANE - 1 }}
          />
        );
      })}
    </div>
  );
}

/** The pad places the same bar the song canvas draws. */
function CanvasBar({
  clip,
  className,
  style,
  padId,
}: {
  clip: AudioClip;
  className: string;
  style: CSSProperties;
  padId?: string;
}) {
  const transport = useTransportStore();
  const project = useProjectStore();
  const section = project.completedSections[clip.sectionId]
    ?? project.sections.find((item) => item.id === clip.sectionId);

  return (
    <SectionClip
      clip={clip}
      sectionStart={section?.startTime ?? clip.startTime}
      sectionEnd={section?.endTime ?? clip.endTime}
      channels={section?.stems[clip.stem]}
      sectionId={clip.sectionId}
      transport={transport}
      selectable={false}
      className={className}
      style={style}
      padId={padId}
    />
  );
}
