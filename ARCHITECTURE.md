# Architecture

```
┌──────────────────────── Tauri 2 desktop app ─────────────────────────┐
│ React 19 + TypeScript + Tailwind 4 + Sigma.js/Graphology (UI only)   │
│ Rust shell: window, notifications; starts the core with a secret     │
└───────────────┬──────────────────────────────────────────────────────┘
                │ HTTP RPC + WebSocket events on 127.0.0.1 (admin secret)
┌───────────────▼────────── studio core (services/core) ───────────────┐
│ The ONLY process that touches SQLite (node:sqlite, FTS5, WAL)        │
│ adminApi.ts  → the user's actions (UI)                               │
│ agentApi.ts  → agent tools: token → session → project, strict schemas│
│ domains/     → projects/sessions, memories, tasks, messages,         │
│                handoffs/checkpoints, usage, locks, graph, workspace, │
│                tool adapters                                         │
└───────▲──────────────────────────────────────────────────────────────┘
        │ HTTP on 127.0.0.1 with the session key (Bearer)
┌───────┴─── services/mcp-server (stdio) ───┐
│ Proxies tools/list and tools/call. Holds   │◄── Claude Code / Codex
│ no data and makes no access decisions.     │    (each with its own session key)
└────────────────────────────────────────────┘
```

## Key decisions
- **One TypeScript core instead of Rust + Python services.** A single writer to SQLite keeps every isolation check in one place.
- **A session is a studio-issued key, not a provider chat.** You authorize a session for one project and get a key. Only its SHA-256 hash is stored. The key goes into the MCP config of the one agent session you choose. Agents never read `~/.codex` or `~/.claude`. Brimtail reads earlier chats only for **Connect existing chat**, and opens only the chat the user picks in full.
- **No project argument on any agent tool.** The project always comes from the key. Schemas are strict, so an extra `project_id` is rejected.
- **The graph is derived, never stored.** Nodes and edges are rebuilt from the real tables on every request. Only node positions you drag are saved (`graph_layout`).
- **Database-level guards.** Triggers reject relations, dependencies and messages that would cross projects, even if application code had a bug.

## Agent tools (MCP)
All of them are in `services/core/src/agentApi.ts`. To keep an agent's context small, its tool list holds the common ones; it finds and runs the rest with `tools_find` and `tools_use`. The main groups:
- **Start and context:** `session_start`, `session_whoami`, `project_get_context`, `project_get_updates`
- **Memory:** `memory_*`, `graph_links`, `canvas_*`
- **Tasks, plans and reviews:** `task_*`, `plan_*`, `agent_request_review`, `agent_submit_review`, `review_respond`
- **Talking:** `agent_send_message`, `agent_read_inbox`, `agent_request_decision`, `concept_request_approval`
- **Handing over:** `handoff_*`, `checkpoint_save`, `usage_*`
- **Files and evidence:** `file_lock_*`, `artifact_*`, `test_report`
- **Learning:** `lesson_*`, `skill_*`, `playbook_*`, `library_*`
- **Looking and clicking:** `browser_*`, `computer_*`, `preview_status`
- **Blender and Roblox:** `bridge_*`, plus the bridges' own tools

## Connect existing chat
Code in `services/core/src/chatImport`, screens in `ConnectChat.tsx` (the steps) and `ConnectedChats.tsx` (the card on the Projects page). User-only admin calls, except the five agent tools named below.
- `readers.ts`: finds, lists and reads the chat files; `redact`. Leaves out Brimtail's own runs and Codex helpers, and finds a chat's current folder after a rename.
- `engine.ts`: a connected chat is a row in `chat_links`; the import and every update are rows in `chat_imports`, each from the byte where the last one stopped. Batches with a digest, so it can stop and continue. Undo (newest update) and delete; search and reading for the user and for agents.
- `notes.ts`: the chat's own AI without tools (`codexNotes.ts` for Codex) reads the text in parts of 40,000 characters; every part's memories are saved at once (`chat_notes` holds the progress, `chat_import_memories` what was made or changed, for undo). No limit on how many. Newer words replace older ones, but never a memory you changed. Uses the project's own model for that AI. Paths into the chat's first folder become paths into the project's; `pointToProjectFolder` does that once at startup for older memories.
- `files.ts`: compares and copies the chat's folder into the project's; undo from `chat-copies` in the data folder.
- `connect.ts`: the session, the key file and the command `node main.mjs --connect <file>`.
- `links.ts` `linkedRules`: what a connected chat is told (work folder, backup folder, small jobs), given as the connection's instructions, by `session_start` and by `brimtail_check`. `backupGuard.ts`: the hook that refuses changes in the first folder (Claude only).
- `commands.ts`: `brimtail_sync`, `brimtail_check`, `brimtail_help`, listed only for connected chats. All agents of the project have `imported_chat_search` and `imported_chat_read` (through `tools_find`).

## Workers
Code in `services/core/src/workers.ts` (when one starts, runs and ends) and `domains/workers.ts` (what it may do). Tables: `workers`; `sessions.worker` and `managed_runs.worker` hold its name.
- A worker is a session of its own, bound to one task as reviewer or owner. The main AI's runs, inbox and queue never mix with it: main-only queries use `worker IS NULL`.
- It uses the same runner, folder guard and rule checks as a managed run (`execute()` in `managed.ts`).
- `workerGate` runs before every tool call: a worker can only act on its own task, and the main AI can't claim or review what a worker is on.
- `endWorker` revokes the key first, then frees locks, browser views and tasks, and gives unfinished work back. `cleanupWorkers` does the same at startup for leftovers.

## Computer control and setup lists

`computer.ts` holds the requests (`computer_requests`), your choices (`projects.settings.computer`) and the checks; the tools are `computer_ask`, `computer_open`, `computer_look`, `computer_do` and `computer_done`. `windowHelper.ts` is one hidden PowerShell process (JSON lines) that sees windows, takes pictures and clicks; it closes after 3 idle minutes. `bridges.ts` uses the same helper to see that Roblox Studio is minimized.

`domains/setup.ts` gives each rule set a setup list (`setupDefaults.ts`, or yours in `rule_sets.setup`); what you ticked is in `projects.settings.setup`.

## Two ways to work
- **Attached:** you use a normal Claude Code or Codex session that has the MCP server set up. It reads and writes the project through the tools.
- **Managed:** Brimtail starts and resumes the command-line versions itself (`managed.ts`) when a message, review or task is waiting, and stops them at your limits. A run's key is replaced before every run, and written only to a file in the data folder while it lasts.

## Folder map
| Path | What |
|---|---|
| `packages/shared-types` | Types shared by the core and the UI |
| `services/core/src/migrations.ts` | Database schema and its upgrades |
| `services/core/src/agentApi.ts` | Every agent tool and the single authorization gate |
| `services/core/test` | Isolation, collaboration and end-to-end MCP tests |
| `services/mcp-server` | Stdio MCP proxy |
| `apps/desktop/src` | UI pages and components |
| `apps/desktop/src-tauri` | Rust desktop shell |
| `scripts/dev.mjs` | Browser dev mode launcher |
