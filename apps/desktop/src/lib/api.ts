// Connection to the local studio core. In the desktop app the Rust shell starts the
// core and hands us {port, secret}; in browser dev mode scripts/dev.mjs passes them via env.
import type { StudioEvent } from "@brimtail/shared-types";

interface Conn {
  port: number;
  secret: string;
}

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let connPromise: Promise<Conn> | null = null;

async function loadConn(): Promise<Conn> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    for (let i = 0; i < 100; i++) {
      const c = await invoke<Conn | null>("core_connection").catch((e) => {
        throw e instanceof Error ? e : new Error(String(e)); // the app's own messages arrive as plain text
      });
      if (c) return c;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("The studio core did not start. Check that Node.js 24+ is installed.");
  }
  const port = Number(import.meta.env.VITE_BRIMTAIL_PORT);
  const secret = import.meta.env.VITE_BRIMTAIL_SECRET as string;
  if (!port || !secret) throw new Error("Not connected: start the app with `npm run dev` or the desktop app.");
  return { port, secret };
}

export const connection = () => (connPromise ??= loadConn());

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function rpc<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const c = await connection();
  const res = await fetch(`http://127.0.0.1:${c.port}/admin/rpc`, {
    method: "POST",
    headers: { authorization: `Bearer ${c.secret}`, "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data?.error?.code ?? "error", data?.error?.message ?? `Request failed (${res.status})`);
  return data.result as T;
}

/** File Explorer's "choose a folder" window (desktop app only). Null when you cancel. */
export async function pickFolder(): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>("pick_folder").catch((e) => {
    throw new Error(String(e));
  });
}

// ---------- live events ----------
type Listener = (ev: StudioEvent) => void;
const listeners = new Set<Listener>();
let statusListeners = new Set<(ok: boolean) => void>();
export let connected = false;

function setConnected(v: boolean) {
  connected = v;
  statusListeners.forEach((l) => l(v));
}

/** One connection, ever: it's being made, open, or waiting to try again. Without this every part of the
 *  window that asked while it was being made got a connection of its own, and each event came in many times. */
let started = false;

async function openSocket() {
  try {
    const c = await connection();
    const ws = new WebSocket(`ws://127.0.0.1:${c.port}/events`);
    ws.onopen = () => ws.send(JSON.stringify({ auth: c.secret }));
    ws.onmessage = (m) => {
      const ev = JSON.parse(String(m.data));
      if (ev.topic === "ready") return setConnected(true);
      listeners.forEach((l) => l(ev));
    };
    ws.onclose = () => {
      setConnected(false);
      setTimeout(openSocket, 1500);
    };
  } catch {
    setTimeout(openSocket, 2000);
  }
}

export function subscribe(l: Listener) {
  listeners.add(l);
  if (!started) {
    started = true;
    openSocket();
  }
  return () => {
    listeners.delete(l);
  };
}

export function onConnection(l: (ok: boolean) => void) {
  statusListeners.add(l);
  return () => {
    statusListeners.delete(l);
  };
}

export async function desktopNotify(title: string, body: string) {
  if (!isTauri()) {
    if ("Notification" in window && Notification.permission === "granted") new Notification(title, { body });
    return;
  }
  const n = await import("@tauri-apps/plugin-notification");
  let ok = await n.isPermissionGranted();
  if (!ok) ok = (await n.requestPermission()) === "granted";
  if (ok) n.sendNotification({ title, body });
}

export function download(filename: string, content: string, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
