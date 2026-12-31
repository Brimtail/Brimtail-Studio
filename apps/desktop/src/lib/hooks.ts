import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Project, Settings, StudioEvent } from "@brimtail/shared-types";
import { rpc, subscribe } from "./api";

/** Fetches an RPC method and re-fetches whenever a matching live event arrives. */
export function useRpc<T>(method: string | null, params: Record<string, unknown> = {}, topics: StudioEvent["topic"][] = []) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!method);
  const key = JSON.stringify(params);
  const seq = useRef(0);

  const reload = useCallback(async () => {
    if (!method) return;
    const my = ++seq.current;
    try {
      const r = await rpc<T>(method, JSON.parse(key));
      if (my === seq.current) {
        setData(r);
        setError(null);
      }
    } catch (e: any) {
      if (my === seq.current) setError(e.message);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [method, key]);

  useEffect(() => {
    setLoading(!!method);
    reload();
  }, [reload, method]);

  const topicsKey = topics.join(",");
  useEffect(() => {
    if (!topics.length) return;
    let t: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribe((ev) => {
      if (!topicsKey.split(",").includes(ev.topic)) return;
      if (t) clearTimeout(t);
      t = setTimeout(reload, 120);
    });
    return () => {
      unsub();
      if (t) clearTimeout(t);
    };
  }, [topicsKey, reload]);

  return { data, error, loading, reload, setData };
}

export interface AppState {
  projects: Project[];
  project: Project | null;
  setProjectId: (id: string) => void;
  settings: Settings | null;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  page: string;
  go: (page: string, arg?: string) => void;
  pageArg: string | null;
  /** Shows the first-launch setup or the tour again. */
  show: (what: "setup" | "tour") => void;
  toast: (msg: string, kind?: "info" | "error" | "success") => void;
}

export const AppCtx = createContext<AppState>(null as any);
export const useApp = () => useContext(AppCtx);

/** Runs an action, toasting errors. Returns the result or undefined on failure. */
export function useAction() {
  const { toast } = useApp();
  return useCallback(
    async <T,>(fn: () => Promise<T>, success?: string): Promise<T | undefined> => {
      try {
        const r = await fn();
        if (success) toast(success, "success");
        return r;
      } catch (e: any) {
        toast(e.message ?? String(e), "error");
        return undefined;
      }
    },
    [toast],
  );
}

export const fmtTime = (iso: string | null | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  // Future times (reset times, next runs) read as "in 2h", never "just now".
  if (diff < -60) {
    const ahead = -diff;
    if (ahead < 3600) return `in ${Math.round(ahead / 60)}m`;
    if (ahead < 86400) return `in ${Math.round(ahead / 3600)}h`;
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
};

/** A usage reset time: "resets in 3h", or a plain note when it has already passed (the reading is old). */
export const fmtReset = (iso: string | null | undefined) => {
  if (!iso) return "reset time unknown";
  return Date.parse(iso) <= Date.now() ? "reset time passed, waiting for a new reading" : `resets ${fmtTime(iso)}`;
};

export const label = (s: string | null | undefined) => (s ? s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()) : "—");
