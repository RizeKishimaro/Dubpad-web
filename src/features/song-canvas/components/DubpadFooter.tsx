import dubpadLogo from "../assets/dubpad-logo.svg";

import "./DubpadFooter.css";

/**
 * The DUBPAD footer bar (Figma "Footer bar."). Rendered at the app shell's top
 * level so it stays visible over the import screen as well as the song canvas.
 */
export function DubpadFooter() {
  return (
    <footer className="dubpad-footer">
      <img className="dubpad-footer__logo" src={dubpadLogo} alt="DUBPAD" draggable={false} />
    </footer>
  );
}
