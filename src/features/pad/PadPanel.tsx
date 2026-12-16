import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import { audioEngine } from "../audio-engine/AudioEngine";
import { ClipControls } from "../song-canvas/components/ArrangementGrid";
import { useClipStore, type AudioClip } from "../../stores/clip.store";
import { getProjectState } from "../../stores/project.store";
import { useTransportStore } from "../../stores/transport.store";
import {
  PAD_COLUMN,
  PAD_COLUMNS,
  PAD_LANE,
  PAD_LANES,
  PAD_STRIP,
  type CarriedClip,
} from "./padLayout";
import { closePad, getPadState, togglePad, usePadState, type PadClip } from "./padStore";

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
  const [barDrag, setBarDrag] = useState(false);
  const frame = usePadFrame(pad.open);
  useKeepOpenOverFooter(pad.open, barDrag);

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
      <button type="button" className="pad-panel__tab" onClick={() => togglePad()}>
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
                <PadTile key={clip.id} clip={clip} />
              ))}
            </div>
          </div>
          <PadScrollbar scrollRef={scrollRef} onDragChange={setBarDrag} />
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

/** The footer is part of the bottom edge. Moving onto it keeps the pad over the canvas. */
function useKeepOpenOverFooter(open: boolean, barDrag: boolean) {
  useEffect(() => {
    if (!open) return;

    const onMove = (event: PointerEvent) => {
      if (barDrag || getPadState().dragging) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".pad-panel, .dubpad-footer")) return;
      closePad();
    };

    window.addEventListener("pointermove", onMove);
    return () => window.removeEventListener("pointermove", onMove);
  }, [open, barDrag]);
}

function activeLeaves(id: string, clips: Readonly<Record<string, AudioClip>>): AudioClip[] {
  const clip = clips[id];
  if (!clip?.padCopy) return [];
  if (clip.active) return [clip];
  return clip.childClipIds.flatMap((childId) => activeLeaves(childId, clips));
}

function PadTile({ clip }: { clip: PadClip }) {
  const clips = useClipStore().clips;
  const root = clips[clip.sourceClipId];
  if (!root) return null;
  const leaves = activeLeaves(root.id, clips);
  const span = Math.max(0.0001, root.endTime - root.startTime);
  const columnLeft = PAD_STRIP + clip.column * PAD_COLUMN;

  return (
    <>
      {leaves.map((leaf) => {
        const offset = (leaf.startTime - root.startTime) / span;
        const fraction = Math.max(0, (leaf.endTime - leaf.startTime) / span);
        return (
          <BarFace
            key={leaf.id}
            leaf={leaf}
            className="pad-clip"
            left={columnLeft + offset * PAD_COLUMN + 1}
            top={clip.lane * PAD_LANE + 1}
            width={Math.max(8, fraction * PAD_COLUMN - 1)}
          />
        );
      })}
    </>
  );
}

function PadScrollbar({
  scrollRef,
  onDragChange,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  onDragChange: (dragging: boolean) => void;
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
    onDragChange(true);

    const move = (ev: PointerEvent) => {
      const rect = track.getBoundingClientRect();
      const ratio = rect.width <= 0 ? 0 : (ev.clientX - rect.left - metrics.width / 2) / rect.width;
      const max = el.scrollWidth - el.clientWidth;
      el.scrollLeft = Math.min(1, Math.max(0, ratio)) * max;
    };

    move(event.nativeEvent);
    const up = () => {
      onDragChange(false);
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
          <BarFace
            key={clip.sourceClipId}
            leaf={leaf}
            className="pad-ghost__clip"
            width={Math.max(44, clip.fraction * PAD_COLUMN - 1)}
          />
        );
      })}
    </div>
  );
}

function BarFace({
  leaf,
  className,
  left,
  top,
  width,
}: {
  leaf: AudioClip;
  className: string;
  left?: number;
  top?: number;
  width: number;
}) {
  const transport = useTransportStore();
  const ratios = pieceRatios(leaf);
  const peaks = useWaveform(leaf.sectionId, leaf.stem, ratios.startRatio, ratios.endRatio);

  return (
    <div
      className={`arrangement-clip arrangement-clip--${leaf.stem} ${className}`}
      style={{ width, height: PAD_LANE - 1, left, top }}
    >
      {peaks.length > 0 && (
        <svg
          className="arrangement-clip__waveform"
          viewBox={`0 0 ${width} 44`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <path d={pathFromPeaks(peaks, width, 44)} />
        </svg>
      )}
      <ClipControls clip={leaf} transport={transport} />
    </div>
  );
}

function pieceRatios(clip: AudioClip) {
  const project = getProjectState();
  const section = project.completedSections[clip.sectionId]
    ?? project.sections.find((item) => item.id === clip.sectionId);
  const duration = (section?.endTime ?? 0) - (section?.startTime ?? 0);
  if (!section || duration <= 0) return { startRatio: 0, endRatio: 1 };
  const startRatio = Math.min(1, Math.max(0, (clip.startTime - section.startTime) / duration));
  const endRatio = Math.min(1, Math.max(startRatio, (clip.endTime - section.startTime) / duration));
  return { startRatio, endRatio };
}

function useWaveform(sectionId: string, stem: PadClip["stem"], startRatio: number, endRatio: number) {
  const [peaks, setPeaks] = useState<number[]>([]);

  useEffect(() => {
    let cancelled = false;
    void audioEngine.getServerWaveformPeaks(sectionId, stem, 90)
      .then((loaded) => {
        if (cancelled || !loaded?.length) return;
        const start = Math.floor(startRatio * loaded.length);
        const end = Math.max(start + 1, Math.ceil(endRatio * loaded.length));
        setPeaks(loaded.slice(start, end));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sectionId, stem, startRatio, endRatio]);

  return peaks;
}

function pathFromPeaks(peaks: number[], width: number, height: number) {
  const center = height / 2;
  return peaks.map((peak, index) => {
    const x = (index / peaks.length) * width;
    const amplitude = Math.max(1, Math.min(1, peak) * center * 0.9);
    return `M ${x.toFixed(2)} ${(center - amplitude).toFixed(2)} L ${x.toFixed(2)} ${(center + amplitude).toFixed(2)}`;
  }).join(" ");
}
