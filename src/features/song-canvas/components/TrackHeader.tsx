import { useState } from "react";
import {
  useClipStore,
  splitAllActiveClips,
} from "../../../stores/clip.store";
import { audioEngine } from "../../audio-engine/AudioEngine";
import "./TrackHeader.css";

export type TrackType = "drums" | "bass" | "vocals" | "other";
interface TrackHeaderProps { type: TrackType; }

type IconName =
  | "drums" | "bass" | "vocals" | "other"
  | "loop" | "scissors" | "link" | "volume" | "filter" | "export";

function Icon({ name }: { name: IconName }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
    focusable: false as const,
  };

  switch (name) {
    case "drums":
      return <svg {...common}><ellipse cx="12" cy="7" rx="8" ry="3" /><path d="M4 7v9c0 1.7 3.6 3 8 3s8-1.3 8-3V7M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" /><path d="m8 4 2 2m6-2-2 2" /></svg>;
    case "bass":
      return <svg {...common}><path d="M4 18c3-6 5-6 8 0s5 6 8 0" /><path d="M4 12c3-6 5-6 8 0s5 6 8 0M4 6c3-6 5-6 8 0s5 6 8 0" /></svg>;
    case "vocals":
      return <svg {...common}><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3m-4 0h8" /></svg>;
    case "other":
      return <svg {...common}><path d="M3 12c2.2-5 4.4-5 6.6 0s4.4 5 6.6 0 4.4-5 5.8 0" /><path d="M3 18c2.2-5 4.4-5 6.6 0s4.4 5 6.6 0 4.4-5 5.8 0" /></svg>;
    case "loop":
      return <svg {...common}><path d="m17 2 4 4-4 4" /><path d="M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4" /><path d="M21 13v2a3 3 0 0 1-3 3H3" /></svg>;
    case "scissors":
      return <svg {...common}><circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="m8.1 8.1 12.8 12.8M14 6l-3.5 3.5M8.1 15.9 20 4" /></svg>;
    case "link":
      return <svg {...common}><path d="M10 13a5 5 0 0 0 7.1 0l3-3A5 5 0 0 0 13 2.9l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.1 0l-3 3A5 5 0 0 0 11 21.1l1.7-1.7" /></svg>;
    case "volume":
      return <svg {...common}><path d="M11 5 6 9H3v6h3l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7m3-10a9 9 0 0 1 0 13" /></svg>;
    case "filter":
      return <svg {...common}><path d="M4 5h16l-6.5 7.5V19l-3 1v-7.5z" /></svg>;
    case "export":
      return <svg {...common}><path d="M12 3v12m-5-5 5 5 5-5" /><path d="M5 17v4h14v-4" /></svg>;
  }
}

const tracks = {
  drums: { label: "DRUMS", icon: "drums", color: "#f0441e" },
  bass: { label: "BASS", icon: "bass", color: "#2850df" },
  vocals: { label: "VOCALS", icon: "vocals", color: "#159966" },
  other: { label: "OTHER", icon: "other", color: "#ed4385" },
} satisfies Record<TrackType, { label: string; icon: IconName; color: string }>;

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
        <div className="track-header__icon"><Icon name={track.icon} /></div>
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
              active={globalLoop} onClick={toggleGlobalLoop}><Icon name="loop" /></ActionButton>
            <ActionButton label="Cut all active clips in half" onClick={cutAll}><Icon name="scissors" /></ActionButton>
            <ActionButton label="Link tool (select a split clip to link)"><Icon name="link" /></ActionButton>
          </div>
        </div>
        <div className="track-header__group track-header__group--master">
          <div className="track-header__group-label">Master</div>
          <div className="track-header__group-buttons">
            <ActionButton label={allMuted ? "Unmute all tracks" : "Mute all tracks"} active={allMuted} onClick={toggleAllMute}>
              <Icon name="volume" />
            </ActionButton>
            <ActionButton label="Master filter icon (visual only)"><Icon name="filter" /></ActionButton>
            <ActionButton label="Master export icon (visual only)"><Icon name="export" /></ActionButton>
          </div>
        </div>
      </div>
    </header>
  );
}
