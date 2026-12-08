import { useState } from "react";
import {
  useClipStore,
  splitAllActiveClips,
} from "../../../stores/clip.store";
import { audioEngine } from "../../audio-engine/AudioEngine";
import "./TrackHeader.css";

export type TrackType = "drums" | "bass" | "vocals" | "other";
interface TrackHeaderProps { type: TrackType; }

const tracks = {
  drums: { label: "DRUMS", icon: "/icons/figma/icon-drums.svg", color: "#f0441e" },
  bass: { label: "BASS", icon: "/icons/figma/icon-bass.svg", color: "#2850df" },
  vocals: { label: "VOCALS", icon: "/icons/figma/icon-vocals.svg", color: "#159966" },
  other: { label: "OTHER", icon: "/icons/figma/icon-other.svg", color: "#ed4385" },
} satisfies Record<TrackType, { label: string; icon: string; color: string }>;

function Icon({ src }: { src: string }) {
  return <span className="ui-glyph" style={{ "--icon": `url(${src})` } as React.CSSProperties} aria-hidden="true" />;
}

function ActionButton({ label, active = false, onClick, children }: {
  label: string; active?: boolean; onClick?: () => void; children: React.ReactNode;
}) {
  return <button type="button" className={active ? "is-active" : ""} title={label}
    aria-label={label} aria-pressed={onClick ? active : undefined} onClick={onClick}>{children}</button>;
}

export function TrackHeader({ type }: TrackHeaderProps) {
  const [muted, setMuted] = useState(false);
  const [solo, setSolo] = useState(false);
  const [, refreshGlobalState] = useState(0);
  const clipState = useClipStore();
  const track = tracks[type];
  const globalLoop = audioEngine.isGlobalArrangementLoopEnabled();
  const allMuted = audioEngine.areAllTracksMuted();
  const hasActiveClips = Object.values(clipState.clips).some(clip => clip.active);

  const toggleGlobalLoop = () => {
    audioEngine.setGlobalArrangementLoop(!audioEngine.isGlobalArrangementLoopEnabled());
    refreshGlobalState(value => value + 1);
  };
  const cutAll = () => {
    if (hasActiveClips) splitAllActiveClips();
  };
  const toggleAllMute = () => {
    audioEngine.setAllTracksMuted(!audioEngine.areAllTracksMuted());
    refreshGlobalState(value => value + 1);
  };

  return (
    <header className={`track-header track-header--${type}`} style={{ "--track-color": track.color } as React.CSSProperties}>
      <div className="track-header__identity">
        <div className="track-header__icon"><span className="track-header__glyph"
          style={{ "--icon": `url(${track.icon})` } as React.CSSProperties} aria-hidden="true" /></div>
        <span className="track-header__name">{track.label}</span>
      </div>
      <div className="track-header__control-panel">
        <div className="track-header__group track-header__group--mute">
          <div className="track-header__group-label">Mute/<br />Solo</div>
          <div className="track-header__group-buttons">
            <ActionButton label={`${track.label} mute`} active={muted} onClick={() => setMuted(value => {
              const next = !value; audioEngine.setTrackMuted(type, next); return next;
            })}>M</ActionButton>
            <ActionButton label={`${track.label} solo`} active={solo} onClick={() => setSolo(value => {
              const next = !value; audioEngine.setTrackSolo(type, next); return next;
            })}>S</ActionButton>
          </div>
        </div>
        <div className="track-header__group track-header__group--assign">
          <div className="track-header__group-label">Assign</div>
          <div className="track-header__group-buttons">
            <ActionButton label={globalLoop ? "Disable global arrangement loop" : "Enable global arrangement loop"}
              active={globalLoop} onClick={toggleGlobalLoop}><Icon src="/icons/figma/btn-loop.svg" /></ActionButton>
            <ActionButton label="Cut all active clips in half" onClick={cutAll}><Icon src="/icons/figma/btn-scissors.svg" /></ActionButton>
            <ActionButton label="Link tool (select a split clip to link)" ><Icon src="/icons/figma/btn-link.svg" /></ActionButton>
          </div>
        </div>
        <div className="track-header__group track-header__group--master">
          <div className="track-header__group-label">Master</div>
          <div className="track-header__group-buttons">
            <ActionButton label={allMuted ? "Unmute all tracks" : "Mute all tracks"} active={allMuted} onClick={toggleAllMute}>
              <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 8h3l4-3v10l-4-3H3z" />{allMuted ? <path d="m13 7 4 6m0-6-4 6" /> : <path d="M13 7a4 4 0 0 1 0 6M15 4a8 8 0 0 1 0 12" />}
              </svg>
            </ActionButton>
            <ActionButton label="Master monitor icon (visual only)"><span aria-hidden="true">◉</span></ActionButton>
            <ActionButton label="Export icon (visual only)"><span aria-hidden="true">⇩</span></ActionButton>
          </div>
        </div>
      </div>
    </header>
  );
}
