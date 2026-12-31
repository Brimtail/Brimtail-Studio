# Blender and Roblox Studio bridges

Brimtail can give your agents the tools of **Blender** and **Roblox Studio**. Both bridges are off until you turn them on (Integrations → Bridges), and then again for each project. Brimtail runs both servers itself, checks every call against the rules below, and logs it. Pause and Emergency stop cover them. The code is in `services/core/src/bridges.ts`.

## What you need
- **Blender:** the *MCP for Blender* add-on, and `uv` (the server is started with `uvx mcp-for-blender`). It listens on this PC only. Brimtail switches its telemetry off when it connects.
- **Roblox Studio:** its built-in MCP server switched on.
- **Rojo** (optional): keeps a game's scripts as files in your project folder. Start it from Brimtail or run it yourself, and connect with the Rojo plugin in Studio.

## What never happens
- Agents never publish or post your game. `save_place` is the same as Ctrl+S.
- Tools that make things on Roblox's servers or with paid AI services are blocked.
- A tool Brimtail hasn't reviewed is blocked until the rules list it.

## Roblox Studio
| Tools | Rule |
|---|---|
| Looking: the game tree, scripts, console | Always allowed |
| `http_get` | Only roblox.com, for the documentation |
| Changes: `multi_edit`, `execute_luau`, `insert_asset` | Lock the area they change (`brimtail_area`). Locks end 15 minutes after the last change; `bridge_release` gives them back sooner |
| Play tests, input, screenshots, video, saving | Short turns, one agent at a time |
| Free assets | Searches are forced to free items, and only items from those results can be inserted. Scripts inside have to be read and reported (`bridge_asset_check`) before the game can be saved |
| `open_cloud_invoke` | Only for uploading the agents' own models, meshes and animations from the project's folders to your Roblox account, and checking on them |
| Other uploads, feedback, skills, generators, Roblox's own AI | Blocked |

## Blender
| Tools | Rule |
|---|---|
| `get_scene_info`, `look`, `get_addon_status` | Always allowed |
| `execute_blender_code` | Allowed, and the code is logged |
| Assets | Poly Haven only (free, CC0) |
| Generators, trajectory feedback | Blocked. Your prompts are never passed on |

## Working with Rojo
Once a game's Rojo folder is set, scripts are changed as files only, so file locks, reviews and Time Machine cover them. A script changed inside Studio would be overwritten by Rojo. Models and the map stay in Studio.
