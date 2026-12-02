
import { useEffect, useRef } from "react";
import { audioEngine } from "./AudioEngine";
import { registerTransportFrameRenderer, useTransportStore } from "../../stores/transport.store";
import "./TransportBar.css";

function formatTime(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remaining = Math.floor(seconds % 60);

  return `${minutes}:${String(remaining).padStart(2, "0")}`;
}

export function TransportBar() {
  const transport = useTransportStore();
  const durationRef = useRef(transport.duration);
  const currentTimeElement = useRef<HTMLSpanElement>(null);
  const progressElement = useRef<HTMLDivElement>(null);
  const displayedTime = useRef("");

  useEffect(() => {
    durationRef.current = transport.duration;
  }, [transport.duration]);

  useEffect(() => {
    const unregister = registerTransportFrameRenderer((position) => {
      const timeLabel = formatTime(position);
      if (currentTimeElement.current && displayedTime.current !== timeLabel) {
        displayedTime.current = timeLabel;
        currentTimeElement.current.textContent = timeLabel;
      }
      if (progressElement.current) {
        const duration = durationRef.current;
        const progress = duration > 0 ? (position / duration) * 100 : 0;
        progressElement.current.style.transform = `scaleX(${progress / 100})`;
      }
    });
    return () => {
      unregister();
    };
  }, []);

  return (
    <div className="transport-bar">
      <div className="transport-bar__controls">
        <button
          type="button"
          onClick={() => audioEngine.stop()}
          title="Stop"
        >
          ■
        </button>

        <button
          type="button"
          onClick={() => audioEngine.togglePlayback()}
          onPointerEnter={() => { void audioEngine.prepareArrangementWindow().catch(() => undefined); }}
          onFocus={() => { void audioEngine.prepareArrangementWindow().catch(() => undefined); }}
          title={transport.isPlaying ? "Pause" : "Play"}
          className="transport-bar__play"
        >
          {transport.isPlaying ? "Ⅱ" : "▶"}
        </button>
      </div>

      <div className="transport-bar__timeline">
        <span ref={currentTimeElement}>{formatTime(0)}</span>

        <div className="transport-bar__progress">
          <div
            className="transport-bar__progress-fill"
            ref={progressElement}
          />
        </div>

        <span>{formatTime(transport.duration)}</span>
      </div>

      <span className="transport-bar__status">
        {transport.isPlaying
          ? "PLAYING"
          : transport.isPaused
            ? "PAUSED"
            : transport.isBuffering
              ? "BUFFERING"
              : "STOPPED"}
      </span>
    </div>
  );
}
