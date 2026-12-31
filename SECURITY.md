# Security and privacy model

## What is enforced (and tested)
| Protection | How | Test |
|---|---|---|
| Unauthorized sessions denied | Every agent call resolves its key; a missing, unknown or revoked key gets 401 | `isolation.test.ts`: all tools × 3 bad-key cases |
| Immediate revocation | The key is re-checked on every call, with no caching | `isolation.test.ts`, and end to end over MCP in `server.test.ts` |
| Project isolation | The project comes only from the key; strict schemas reject `project_id`; every query is scoped; other projects' IDs return "not found" | `isolation.test.ts` |
| Database guards | Triggers reject cross-project relations, dependencies and messages | `isolation.test.ts` |
| Keys never stored | Only the SHA-256 hash is stored; the test scans the raw database file | `isolation.test.ts` |
| Optional credential blocker | **Off by default**. When switched on in Settings, a secret-pattern scanner rejects credentials in memories, messages, tasks, handoffs and checkpoints | `isolation.test.ts` (both on and off) |
| Workers | Each has its own key for one project and one job, revoked when it ends, however it ends; it can't act on other tasks, review its own side's work or start others | `workers.test.ts` |
| File locks in the shell | A command in a run Brimtail starts can't write a source file the agent hasn't locked, or change, move or delete one someone else has locked (commands are read as text, see Honest limits) | `codexGuard.test.ts` |
| Emergency stop | Blocks every agent call (423) and kills running processes | `isolation.test.ts`, checked manually in the UI |
| Loopback only | The server refuses non-loopback hosts; the UI needs a per-launch secret; browser origins are allowlisted; the agent API rejects browser origins | `server.test.ts` |
| Permissions | Per-session permission set, checked on every tool | `isolation.test.ts` |
| User-only actions | Approving memories, deleting, overriding completion, cross-project copy, terminal | `isolation.test.ts` / code |
| Audit log | Every change and every agent tool call (including denials) | Activity Logs page |
| Safe updates | A failed backup stops the update; older versions refuse newer data; the search AI's files must match exactly | `firstRun.test.ts` |
| Conversation limits | An agent turn cap per conversation | `collaboration.test.ts` |
| Chat history only when you ask | Your earlier chats are read only for **Connect existing chat** (below), and only the chat you pick is opened in full. Agents reach only what you imported into their own project, and the folder lock still keeps agents out of `~/.claude` and `~/.codex` | `chatReaders.test.ts`, `chatImportEngine.test.ts`, `chatImportSafety.test.ts`, `chatSync.test.ts` |

## Connect existing chat
- **The list.** Opening the window reads the start and end of every Claude and Codex chat file on this PC (and Codex's `session_index.jsonl`) to show each chat's name, folder, date and size. Nothing from the list is saved or sent to an agent. Runs Brimtail started and Codex's internal helpers aren't listed and can't be imported.
- **The picked chat.** Only the chat you pick is opened in full: for the preview, its pictures, the import and later updates. Chat files are only read, never changed.
- **What is kept.** Your messages, the agent's replies, summaries, the paths of edited files and the pictures you let in. Tool output, thinking and internal lines are left out. The text is stored in the local database under the project you chose. Agents of that project can search it (`imported_chat_search`, `imported_chat_read`), never the original files or another project's chats.
- **Secrets.** Text that looks like a password or key is replaced before it is stored or summarised. This matches patterns, so it can miss some. **Pictures are not checked**: look before you let them in.
- **The chat's first folder is a backup.** Brimtail only adds its connection to the settings there and takes it out again when you disconnect. The connected chat is told never to change anything in it. For Claude, a hook in that folder's settings also refuses edits and commands that would (for every chat you open there, while connected). It reads commands as text: a program or script that builds the path itself gets past it. Codex always lets a chat write in its own folder and only runs hooks you trust by hand, so there it's only told.
- **Writing the memories** (you can untick it) sends the cleaned text to the company whose chat it was: Anthropic through your Claude subscription, or OpenAI through your Codex one; never the other one instead. Claude runs with no tools. Codex has no single switch for that, so it's locked three ways: its tools are switched off, a hook refuses every action, and it runs read-only in an empty folder, without your Codex settings. If it does anything but answer, the answer is thrown away. A version that can't be locked like this isn't used. Text in a chat is treated as data, but a chat could still steer what is written down. The memories are saved right away, marked unverified, under "Imported chats"; only the pinned "Start here" page waits for your OK. Undo and Delete take back what an import wrote; memories changed since then stay.
- **Files.** They're copied from the chat's folder to the project's folder only when you say so. Files that are already there are kept unless you tick them, links to other places aren't followed, and connection settings are left out. Other files with secrets in them (such as `.env`) are copied like any file. The chat's folder isn't changed by this. A Time Machine snapshot and the replaced files are kept, so a copy can be undone.
- **Connecting the chat itself** is a separate choice. It makes a normal session key for this one project, kept in `%LOCALAPPDATA%\BrimtailStudio\connections`. The command you see (and may let Brimtail run) adds the connection and access to the project's folder to the settings in the chat's own folder: `.mcp.json` and `.claude/settings.local.json`, or `.codex/config.toml`. They hold the place of the key, not the key; any program running as you can read it there. Every chat opened in that folder gets the connection. Disconnect removes the lines and ends the key. Your own desktop chats aren't held by Brimtail's folder lock: their app's own permissions apply.
- **Brimtail sync** reaches only the chats that belong to that connection. It shows what's new and saves nothing until it's called again with the key from that look. The chat is told to ask you first; Brimtail can't see whether it did, but every update can be taken back.
- **Other reads of those folders.** Separately from chats, Brimtail reads skill descriptions, CLI settings and the logs of runs it started itself.

## Computer control (Codex, only after you agree)

Codex's own computer use stays off in the runs Brimtail starts. Brimtail has its own, checked version (`computer.ts`, `windowHelper.ts`):

- **You agree per app and per project**: once (10 minutes at most, until it's done, or its run ends) or for the project. Claude and workers can't use it. You can change your choice or switch it off any time. After **Deny** or **Stop** it can't ask or use the screen until you write a new message to Codex; then it has to ask, also for an app you had agreed to for the project (after a Stop).
- **Checked before every action**: your choice, Pause, Emergency stop, that the app is in front, and that the spot belongs to that app. When you used the mouse or keyboard in the last moment it waits, up to 15 seconds in one call, and then does nothing if you're still busy. If you were using that same app, it has to look again first. Stop ends the helper process itself.
- **Never**: browsers, terminals and code editors, Windows itself and its settings, Brimtail and the AI apps, chat, mail, password and money apps. No Windows key, Alt+Tab, Alt+F4 or Studio's publish shortcut. Buttons and dialogs named after publishing, buying, signing out or passwords aren't pressed.
- **Commands that use the mouse, keyboard or screen directly are refused** by the folder guard.
- **What leaves your PC**: pictures of the agreed app's own windows go to Codex (OpenAI), like the other pictures it works with. Other windows aren't in them. Every use is in the Activity Logs, without the pictures or the typed text.
- **Limits**: button names come from Windows; some apps (parts of Roblox Studio and all of Blender) don't give them, so there the "never publish" check relies on the window's title, the shortcuts and the rules. An app you agree to can do whatever that app can do, including opening files outside the project's folder. Agree only to apps you're fine with.

## Installer, setup and the search AI

- **The installer** works for your Windows account only and needs no admin rights. It changes nothing before its last page. It downloads one thing, and only when it's missing: Microsoft WebView2, from Microsoft. It isn't signed, so compare its fingerprint with the one on the Releases page. To check that it's made from this code, build it yourself and run `npm run check:installer` (README, "Check what's inside the installer").
- **Updating and uninstalling** replace or remove only the program, plus Claude Code or Codex if Brimtail installed them (it keeps a note of that in `added-tools`; ones you had before are never touched). Your data stays in `%LOCALAPPDATA%\BrimtailStudio` unless you tick the box to delete it and confirm. Your project folders and your Claude and Codex sign-ins are never deleted. Before a new version changes the database, a backup is made; if that fails, the update of your data stops. An older version refuses data that a newer one saved.
- **Its own Node.js**, when the PC had none, is used by Brimtail and by what Brimtail starts or connects. It isn't added to Windows' own settings.
- **Installing Claude Code or Codex** runs their official npm package, and only when you press Install. **Sign in** says first what will happen, then runs the tool's own sign-in, which opens its maker's page in your browser. What the tool prints is not read or kept. Brimtail asks each tool whether it's signed in and keeps only yes or no. It never sees your password.
- **Adding the search AI later** downloads three fixed files from Hugging Face, only when you press the button. Each must match a fingerprint in the source code (`searchAi.ts`), or it's thrown away. It runs on your PC.
- **The key that controls Brimtail** is made new at every start and is taken out of what other programs can read, so no agent or tool it starts gets it.

## Checking for a new version, notifications and your profile

- Brimtail asks GitHub's public address for the newest release: shortly after it starts and every 6 hours. The request holds no name, key or project. Switch it off in Settings. Brimtail never downloads or installs an update, and the button opens only its own GitHub page.
- To show its name and logo on notifications, the app writes one entry for your Windows account (`HKCU\Software\Classes\AppUserModelId\com.brimtailstudio.desktop`) and a small logo picture in its own data folder.
- Your name and picture for Agent Chat stay in the local database. No agent tool returns them.
- A suggested playbook reaches other projects only after your yes, and only in the version you read.

## Honest limits
1. **Same-user ceiling.** An AI agent with unrestricted shell access runs as your Windows user, so it could read `%LOCALAPPDATA%\BrimtailStudio\studio.sqlite` directly and bypass the studio. What limits this: agents Brimtail starts are held to their project folder: every file and shell action of both goes past the folder guard (`folderGuard.ts`, a hook in both CLIs), and Codex also runs in its `workspace-write` sandbox. The guard reads commands as text, so a script that builds a path itself can still get past it. Codex's commands are offline by default, but how firmly depends on its Windows sandbox: with `unelevated`, which Brimtail picks when you haven't chosen one (no administrator rights needed), ordinary tools such as curl, git and npm are stopped, while a program that opens its own connection isn't. Codex's `elevated` sandbox uses firewall rules and is stricter. The guarantee is "isolation against accidental or instructed cross-project access", not "impossible for a malicious process running as you".
2. **Revocation can't reach into a provider.** Anything a session already read stays in that provider's conversation.
3. **Local storage does not mean offline AI.** Whatever an agent reads is sent to OpenAI or Anthropic under their terms. Provider-side memory settings are managed in their own apps.
4. **The secret scanner is a safety net**, not a guarantee.
5. **Usage numbers** are only shown when reported. Otherwise they show as Unknown.

## Reporting
Found a security problem? Please report it privately on this project's GitHub page (**Security** → **Report a vulnerability**) instead of in a public issue. Don't include real passwords, keys or private chats. If you can, add a failing test to `services/core/test/isolation.test.ts`.
