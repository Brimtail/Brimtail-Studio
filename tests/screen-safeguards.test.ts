import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LimitField } from "../apps/desktop/src/pages/ManagedPanel";
import SettingsPage, { Backups } from "../apps/desktop/src/pages/Settings";
import TerminalPage from "../apps/desktop/src/pages/Terminal";
import ProjectsPage from "../apps/desktop/src/pages/Projects";
import { rpc } from "../apps/desktop/src/lib/api";

const backup = { name: "manual-123.db", size: 123, kind: "manual" };
const archived = { id: "old", name: "Old project", status: "archived" };
const setProjectId = vi.fn();
const updateSettings = vi.fn();
const settings = { theme: "dark", accent: "#8b7cf6", notifications: {}, default_max_turns: 20, agent_time_limit_minutes: 60 };
const state: unknown[] = [];
let cursor = 0;
vi.mock("react", async (original) => ({
  ...await original<typeof React>(),
  useEffect: vi.fn(),
  useRef: () => ({ current: null }),
  useState(initial: unknown) {
    const index = cursor++;
    if (!(index in state)) state[index] = initial;
    return [state[index], (next: unknown) => { state[index] = next; }];
  },
}));
vi.mock("../apps/desktop/src/lib/api", () => ({ rpc: vi.fn() }));
vi.mock("../apps/desktop/src/lib/hooks", () => ({
  useApp: () => ({ project: { id: "current", root_path: "test" }, projects: [], setProjectId, settings, updateSettings }),
  useRpc: (name: string) => ({ data: name === "projects.list" ? [archived] : { backups: [backup] }, reload: vi.fn() }),
  useAction: () => async (fn: () => Promise<unknown>) => fn(),
  fmtTime: String,
  label: String,
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.clearAllMocks();
  state.length = 0;
});
afterEach(() => { vi.unstubAllGlobals(); });

// Re-render with the same hook slots after each simulated interaction.
function render(page: () => React.ReactNode) {
  cursor = 0;
  const nodes: any[] = [];
  function visit(node: any) {
    if (!node?.props) return;
    nodes.push(node.props);
    React.Children.forEach(node.props.children, visit);
  }
  visit(page());
  return nodes;
}

it.each(["Off", "Unlimited"])("reserves %s for the switch", zero => {
  const onSave = vi.fn();
  const nodes = render(() => LimitField({ label: "Limit", value: 10, max: 20, fallback: 5, zero, onSave }));
  const blur = nodes.find(p => p.type === "number").onBlur;
  for (const value of ["", "bad", "0", "-1", "1.5", "21"]) {
    const target = { value, valueAsNumber: Number(value) };
    blur({ target, currentTarget: target });
    expect(onSave).not.toHaveBeenCalled();
    expect(target.value).toBe("10");
  }
  const target = { value: "20", valueAsNumber: 20 };
  blur({ target, currentTarget: target });
  expect(onSave).toHaveBeenLastCalledWith(20);
  nodes.find(p => p.checked === false).onChange(true);
  expect(onSave).toHaveBeenLastCalledWith(0);
});

it.each([["default_max_turns", 0, 20, 501], ["agent_time_limit_minutes", 1, 60, 1441]] as const)("the Settings box for %s keeps its value unless a valid one is typed", (key, index, old, tooBig) => {
  const box = render(SettingsPage).filter(p => p.type === "number")[index];
  const type = (value: string) => {
    const target = { value, valueAsNumber: value === "" ? NaN : Number(value) };
    box.onChange?.({ target, currentTarget: target });
    box.onBlur?.({ target, currentTarget: target });
    return target.value;
  };
  for (const value of ["", "bad", "0", "-1", "1.5", String(tooBig)]) {
    const shown = type(value);
    expect(updateSettings).not.toHaveBeenCalled();
    expect(shown).toBe(String(old));
  }
  type("30");
  expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ [key]: 30 });
});

it("names the backup, allows cancellation and deletes only after confirmation", async () => {
  const request = () => render(Backups).find(p => p.children === "Delete").onClick();
  const dialog = () => render(Backups).find(p => p.open);
  request();
  expect(rpc).not.toHaveBeenCalled();
  expect(render(() => dialog().children).some(p => p.children === backup.name)).toBe(true);
  dialog().onClose();
  expect(dialog()).toBeUndefined();
  expect(rpc).not.toHaveBeenCalled();
  request();
  await render(() => dialog().footer).find(p => p.variant === "danger").onClick();
  expect(rpc).toHaveBeenCalledExactlyOnceWith("backups.delete", { name: backup.name });
});

it("recalls the latest command after repeated Down at the history boundary", async () => {
  const input = () => render(TerminalPage).find(p => p.onKeyDown);
  input().onChange({ target: { value: "example" } });
  await render(TerminalPage).find(p => p.children === "Run").onClick();
  for (const key of ["ArrowDown", "ArrowDown", "ArrowUp"]) input().onKeyDown({ key });
  expect(input().value).toBe("example");
  input().onKeyDown({ key: "ArrowDown" });
  expect(input().value).toBe("");
});

it("restores the archived project and selects it on success", async () => {
  vi.mocked(rpc).mockResolvedValueOnce({ ...archived, status: "active" });
  const restore = render(ProjectsPage).find(p => p.children === "Restore");
  expect(restore).toBeDefined();
  await restore.onClick();
  expect(rpc).toHaveBeenCalledExactlyOnceWith("projects.update", { id: archived.id, patch: { status: "active" } });
  expect(setProjectId).toHaveBeenCalledWith(archived.id);
});
