# How Claude and Codex chats are stored (for "Connect existing chat")

Field names and types, as seen in late 2026. Made-up examples with the same structure are in `services/core/test/fixtures/chats/`.

Both formats are internal and change without notice. Skip line types you don't know, count them, and say so in the preview. Never fail the whole import on one bad line. The last line of a running chat can be cut off.

## Claude Code (also the Code tab of the desktop app)
`~/.claude/projects/<folder path with - for every special character>/<session id>.jsonl`, one JSON object per line. A long chat can have tens of thousands of lines and hundreds of MB.

| Line | Use |
|---|---|
| `type: "user"`, `message.content` a string, or a list with `text` / `image` blocks | What the user wrote. |
| `type: "user"` with `tool_result` blocks | Not the user: a tool's answer. Its `content` is a string or a list, and can hold images (screenshots). |
| `type: "assistant"` | Each line holds one block of a reply: `text`, `tool_use` or `thinking`. Lines with the same `message.id` belong together. Skip `thinking`. |
| `isMeta: true` | Added by the app, not typed. Skip. |
| `isCompactSummary: true` | The app's own summary of everything before it (a long chat has several). Not typed by the user, but a very good, cheap starting point for the overview. |
| `isSidechain: true` | A helper agent's talk. Skip. |
| `type: "custom-title"` | `customTitle` is the chat's name. Repeated many times: the last one counts. |
| `api-request-blob`, `api-request`, `data-flow-records`, `file-history-*`, `attachment`, `system`, `last-prompt`, `queue-operation`, `mode` and more | Internal. Skip. `api-request-blob` repeats messages and images, so reading it doubles everything. |

- Images: `{type: "image", source: {type: "base64", media_type, data}}`; png, jpeg and webp seen. The same picture can appear more than once: compare by hash.
- Useful fields: `timestamp` (UTC), `cwd` (the folder; it can change during a chat), `sessionId`, `uuid`, `parentUuid`. A rewound chat leaves old branches in the file; `parentUuid` shows which line follows which.
- Files worked on: `tool_use` blocks named `Write`, `Edit`, `NotebookEdit` (`input.file_path`). Changes made through a shell command aren't listed.

## Codex
`~/.codex/sessions/<year>/<month>/<day>/rollout-<date>T<time>-<thread id>.jsonl`. Names are in `~/.codex/session_index.jsonl`: `{id, thread_name, updated_at}`.

| Line | Use |
|---|---|
| `type: "session_meta"` (first line) | `payload.id`, `cwd`, `timestamp`, `cli_version`. |
| `event_msg` / `item_completed` with `item.type: "UserMessage"` | What the user wrote. |
| same, `"AgentMessage"` | Codex's messages. |
| same, `"FileChange"` | `item.changes` has the changed paths as its keys. |
| same, `"CommandExecution"`, `"McpToolCall"`, `"ImageView"` | Tool use. `cwd` can be a `file:///` address. |
| `response_item` / `message` | The same messages again. `developer` lines and some `user` lines (project rules, `<environment_context>`) weren't typed by the user. Older chats may only have these: use them when there are no `item_completed` lines, never both. |
| `reasoning`, `token_count`, `token_usage_record`, `world_state`, `turn_context`, `thread_settings_applied` | Internal. Skip. |

- Not seen in the samples, so don't assume: how pictures the user attached are stored, compacted chats, and older versions. Handle what the fixtures show, leave the rest out openly.

## Not stored locally (assumption)
Normal claude.ai and ChatGPT chats are probably only in the export file from the account settings. Leave them out of the first version.

## Reading them
- One stream, line by line. Never load a whole file, and don't run `JSON.parse` on lines whose type you can already tell you'll skip.
- The list of chats must be quick: read only the start and the end of each file (the user may have hundreds), and only after the user opens the "Connect existing chat" window.
- The core does the reading. Agents never get a tool that lists or opens chats.
