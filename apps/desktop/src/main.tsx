import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Bundled fonts (SIL Open Font License), so the app looks the same on every PC.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles.css";
import App from "./App";

// A desktop app shouldn't zoom like a web page: pinch / Ctrl+wheel page zoom made everything
// blurry and fought with the graph's own zoom. (The graph handles its own pinch-zoom.)
window.addEventListener("wheel", (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
window.addEventListener("keydown", (e) => { if (e.ctrlKey && ["=", "+", "-", "0"].includes(e.key)) e.preventDefault(); });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
