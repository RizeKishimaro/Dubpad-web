import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import { audioEngine } from "../audio-engine/AudioEngine";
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

export function PadPanel() {
  const pad = usePadState();
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [barDrag, setBarDrag] = useState(false);
  const firstRow = useFirstCoveredRow(pad.open, panelRef);

  return (
    <div
      ref={panelRef}
      className={`pad-panel${pad.open ? " is-open" : ""}`}
      onPointerLeave={() => {
        if (barDrag || getPadState().dragging) return;
        closePad();
      }}
    >
      <button type="button" className="pad-panel__tab" onClick={() => togglePad()}>
        <span>Canvas</span>
        <svg className="pad-panel__chevron" viewBox="0 0 10 6" aria-hidden="true">
          <path d="M1 1l4 4 4-4" />
        </svg>
      </button>

      {pad.open && (
        <div className="pad-panel__frame">
          <div className="pad-panel__numbers" aria-hidden="true">
            {Array.from({ length: PAD_LANES }, (_, index) => (
              <span key={index}>{String(firstRow + index).padStart(2, "0")}</span>
            ))}
          </div>
          <div ref={scrollRef} className="pad-panel__scroll" data-pad-scroll>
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

function useFirstCoveredRow(open: boolean, panelRef: RefObject<HTMLElement | null>) {
  const [firstRow, setFirstRow] = useState(1);

  useLayoutEffect(() => {
    if (!open) return;

    const measure = () => {
      const grid = document.querySelector(".arrangement-grid");
      const panel = panelRef.current;
      if (!grid || !panel) return;
      const row = Math.round((panel.getBoundingClientRect().top - grid.getBoundingClientRect().top) / PAD_LANE) + 1;
      setFirstRow(Math.max(1, row));
    };

    measure();
    const scroller = document.querySelector(".arrangement-scroll");
    scroller?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    return () => {
      scroller?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [open, panelRef]);

  return firstRow;
}

function PadTile({ clip }: { clip: PadClip }) {
  const peaks = useWaveform(clip.sectionId, clip.stem, clip.startRatio, clip.endRatio);
  const width = Math.max(8, clip.fraction * PAD_COLUMN - 1);

  return (
    <div
      className={`arrangement-clip arrangement-clip--${clip.stem} pad-clip`}
      style={{
        left: PAD_STRIP + clip.column * PAD_COLUMN + 1,
        top: clip.lane * PAD_LANE + 1,
        width,
        height: PAD_LANE - 1,
      }}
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
      <span className="pad-clip__play" aria-hidden="true" />
    </div>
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
  return (
    <div className="pad-ghost" style={{ left: x + 14, top: y + 14 }}>
      {clips.map((clip) => (
        <div
          key={clip.sourceClipId}
          className={`arrangement-clip arrangement-clip--${clip.stem} pad-ghost__clip`}
          style={{ width: Math.max(36, clip.fraction * 140) }}
        >
          <span className="pad-clip__play" aria-hidden="true" />
        </div>
      ))}
    </div>
  );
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
