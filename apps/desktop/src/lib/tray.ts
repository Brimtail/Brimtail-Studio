// System tray: keeps the tray menu's status line current and carries out what's clicked there.
// The Rust shell draws the tray; this side talks to the core (it holds the connection).
import { useEffect, useRef } from "react";
import { desktopNotify, isTauri, rpc, subscribe } from "./api";

interface TrayStatus { text: string; halted: boolean }

export function useTray(go: (page: string) => void, closeToTray: boolean) {
  const goRef = useRef(go);
  goRef.current = go;
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const push = async () => {
      try {
        const st = await rpc<TrayStatus>("tray.status");
        const { invoke } = await import("@tauri-apps/api/core");
        if (alive) await invoke("tray_update", { status: st.text, halted: st.halted, closeToTray });
      } catch {
        /* the tray just keeps its last text */
      }
    };
    const soon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(push, 400);
    };
    push();
    const every = setInterval(push, 30_000);
    const unsub = subscribe((ev) => {
      if (["managed", "halt", "usage", "team", "settings", "sessions"].includes(ev.topic)) soon();
    });
    let unlisten: (() => void) | null = null;
    import("@tauri-apps/api/event").then(({ listen }) =>
      listen<string>("tray", async (e) => {
        if (e.payload === "monitor") goRef.current("monitor");
        if (e.payload === "toggle_halt") {
          const st = await rpc<TrayStatus>("tray.status");
          if (st.halted) {
            await rpc("emergency.resume");
            desktopNotify("Agents may resume", "The emergency stop was lifted from the tray.");
          } else {
            await rpc("emergency.stop");
            desktopNotify("Emergency stop", "All agent access is blocked and running agents were stopped.");
          }
          push();
        }
      }).then((u) => {
        if (alive) unlisten = u;
        else u();
      }),
    );
    return () => {
      alive = false;
      clearInterval(every);
      if (timer) clearTimeout(timer);
      unsub();
      unlisten?.();
    };
  }, [closeToTray]);
}
