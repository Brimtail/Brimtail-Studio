// Signing in to Claude Code and Codex: it says what will happen first, and nothing opens before you agree.
import { useEffect, useState } from "react";
import type { AgentId, AgentSetup, SignIn } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { useAction, useRpc } from "../lib/hooks";
import { ask } from "./ui";

const MAKER: Record<AgentId, string> = { claude: "Anthropic", codex: "OpenAI" };

/** What's installed and signed in, looked up again whenever a sign-in ends or you come back to the window. */
export function useAgentSetup() {
  const act = useAction();
  const found = useRpc<AgentSetup[]>("agents.setup");
  const state = useRpc<SignIn | null>("agents.sign_in_state", {}, ["integrations"]);
  const [checking, setChecking] = useState(false);
  const [inWindow, setInWindow] = useState<AgentId | null>(null);
  const check = async () => {
    setChecking(true);
    const r = await act(() => rpc<AgentSetup[]>("agents.setup"));
    if (r) found.setData(r);
    setChecking(false);
  };
  const status = state.data?.status;
  useEffect(() => {
    if (status === "done") void check();
  }, [status]);
  // Also while a tool is signed out: you may sign in to it somewhere else.
  const waiting = status === "waiting" || !!inWindow || !!found.data?.some((x) => x.installed && x.signed_in === false);
  useEffect(() => {
    if (!waiting) return;
    const again = () => void check();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [waiting]);
  const signIn = async (a: AgentSetup) => {
    const yes = await ask(`Sign in to ${a.name}? This opens ${MAKER[a.agent]}'s own sign-in page in your browser. You sign in there with your own account, so Brimtail never sees your password.\n\nWhen you're done, come back here. Brimtail then only checks whether you're signed in.`, "Continue");
    if (!yes) return;
    setInWindow(null);
    if (await act(() => rpc("agents.sign_in", { agent: a.agent }))) state.reload();
  };
  const useWindow = async (a: AgentSetup) => {
    const yes = await ask(`Use a sign-in window? A black window from ${a.name} opens and tries the page once more. If no page comes, copy the link it shows into your browser. Close the window when you're signed in.`, "Open it");
    if (yes && (await act(() => rpc("agents.sign_in", { agent: a.agent, window: true })))) setInWindow(a.agent);
  };
  const cancel = () => act(() => rpc("agents.sign_in_cancel")).then(() => state.reload());
  return { found, state: state.data, checking, check, signIn, useWindow, cancel, inWindow };
}
type Setup = ReturnType<typeof useAgentSetup>;

/** What's going on with this tool's sign-in, under its name. */
export function SignInStatus({ a, setup, className }: { a: AgentSetup; setup: Setup; className?: string }) {
  if (a.signed_in) return null;
  const mine = setup.state?.agent === a.agent ? setup.state.status : null;
  const link = "text-accent hover:underline";
  const other = <button className={link} onClick={() => setup.useWindow(a)}>Use a sign-in window instead</button>;
  if (setup.inWindow === a.agent) return <p className={className}>Finish this in the window that opened, then come back here.</p>;
  if (mine === "waiting")
    return <p className={className}>Finish this in your browser. No page there? {other} · <button className={link} onClick={setup.cancel}>Cancel</button></p>;
  if (mine === "failed") return <p className={className}>The sign-in didn't finish. Try again. Still no luck? {other}</p>;
  return null;
}
