import React from "react";
import { expect, it, vi } from "vitest";
import UsagePage from "../apps/desktop/src/pages/Usage";
import { rpc } from "../apps/desktop/src/lib/api";

const reset = vi.hoisted(() => vi.fn());
const draft = vi.hoisted(() => ({ used5: "", reset5: "", usedW: "", resetW: "", note: "retry" }));
vi.mock("react", async (original) => ({
  ...await original<typeof React>(),
  useState: (initial: any) => initial?.note === "" ? [draft, reset] : [initial, vi.fn()],
}));
vi.mock("../apps/desktop/src/lib/api", () => ({ rpc: vi.fn() }));
vi.mock("../apps/desktop/src/lib/hooks", () => ({
  useApp: () => ({}),
  useRpc: (name: string) => ({ data: name === "usage.status" ? [{ agent_id: "codex" }] : [] }),
  useAction: () => (fn: () => Promise<unknown>) => fn().catch(() => undefined),
  fmtTime: String, label: String,
}));

function find(node: any, match: (el: any) => boolean): any {
  if (!node?.props) return;
  if (match(node)) return node;
  return React.Children.toArray(node.props.children).map(child => find(child, match)).find(Boolean);
}

it("preserves the usage draft on failure and clears it after a successful retry", async () => {
  vi.stubGlobal("React", React);
  try {
    const agent = find(UsagePage(), el => el.props.u);
    const save = find(agent.type(agent.props), el => el.props.children === "Save").props.onClick;
    vi.mocked(rpc).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ok: true });
    await save();
    expect(reset).not.toHaveBeenCalled();
    await save();
    expect(rpc).toHaveBeenLastCalledWith("usage.manual", expect.objectContaining({ note: "retry" }));
    expect(reset).toHaveBeenCalledOnce();
    const clear = reset.mock.calls[0][0];
    expect(clear(draft).note).toBe("");
    const newer = { note: "new draft" };
    expect(clear(newer)).toBe(newer);
  } finally {
    vi.unstubAllGlobals();
  }
});
