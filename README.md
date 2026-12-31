# Brimtail Studio

![](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?style=flat-square) [![](https://img.shields.io/badge/release-v1.0.0-8b7cf6?style=flat-square)](https://github.com/Brimtail/Brimtail-Studio/releases/latest) [![](https://img.shields.io/badge/license-source%20available-555?style=flat-square)](LICENSE) [![](https://img.shields.io/badge/docs-read%20them-8b7cf6?style=flat-square)](https://brimtail.gitbook.io/brimtail-docs)

Brimtail Studio is a Windows app where AI agents work on your projects together. They share one project's memory, plan the work, check each other, and hand over when one runs out of usage. You see everything they do and can stop it at any time.

**Works with Claude Code and Codex today. More AIs are planned.**

**Read the [docs](https://brimtail.gitbook.io/brimtail-docs) to set up and use every feature.** For the technical side, see [ARCHITECTURE.md](ARCHITECTURE.md). For how it protects you, see [SECURITY.md](SECURITY.md).

> [!IMPORTANT]
> Brimtail Studio is an independent project. It isn't made by, affiliated with, endorsed by or sponsored by Anthropic, OpenAI or any other company whose product it works with. See the [legal notice](#legal-notice).

## Get started

> [!NOTE]
> You need Windows 10 or 11, and your own Claude or ChatGPT account that works with Claude Code or Codex. One is enough, but they're better together. Brimtail needs no API keys.

Pick one way:

| | Best for |
|---|---|
| **[1. Use the installer](#1-use-the-installer-recommended)** (recommended) | Everyone. Nothing to build. |
| **[2. Build the app yourself](#2-build-the-app-yourself)** | You want to check the code and run exactly that. |
| **[3. Build the installer yourself](#3-build-the-installer-yourself)** | You want your own setup file, made from this code. |

### 1. Use the installer (recommended)

1. Download the file that ends in `x64-setup.exe` from the [Releases page](https://github.com/Brimtail/Brimtail-Studio/releases/latest).

2. Check that your file is the real one (optional). Its fingerprint must match the one on the Releases page:

    ```powershell
    Get-FileHash "$HOME\Downloads\Brimtail*setup.exe"
    ```

3. Open the file and follow the pages. It installs only for you and needs no admin rights.

4. Open Brimtail Studio. It helps you add Claude Code and Codex, sign in, and make your first project.

> [!NOTE]
> The installer isn't signed with a paid certificate, so Windows may say **"Windows protected your PC"**. Choose **More info**, then **Run anyway**.

What the installer adds:
- **Node.js:** if your PC has no version 24 or newer, Brimtail gets its own copy that nothing else uses.
- **The search AI:** optional. See [Search by meaning](#search-by-meaning-optional).
- **Microsoft WebView2:** only if your PC doesn't have it. Windows 11 and most Windows 10 PCs do. This is the only part that is downloaded, from Microsoft.

### 2. Build the app yourself

You need:
- [Node.js](https://nodejs.org) 24 or newer
- [Rust](https://rustup.rs) (stable)
- Visual Studio Build Tools with "Desktop development with C++"

1. Download this code (**Code**, then **Download ZIP**), unpack it, and open PowerShell in that folder.

2. Get the packages it uses:

    ```powershell
    npm install
    ```

3. Build the app:

    ```powershell
    npm run build:app
    ```

4. Open `apps\desktop\src-tauri\target\release\brimtail-studio.exe`. Leave it in that folder: it uses the files built next to it.

### 3. Build the installer yourself

1. Do all of [step 2](#2-build-the-app-yourself) first.

2. Open the app you built, go to **Settings** and press **Add the search AI**. The installer needs it.

3. Close the app and make the installer:

    ```powershell
    npm run build:installer
    ```

4. Your installer is in `apps\desktop\src-tauri\target\release\bundle\nsis`.

It also puts a copy of your own Node.js in the installer, for PCs without one. The first time, the build tool downloads the installer maker (NSIS). The fingerprint of your setup file can differ from the one on the Releases page. To compare what's inside, see below.

### Check what's inside the installer

You don't have to take our word for it.

**Look inside, without running it.** Right-click the setup file and unpack it with [7-Zip](https://www.7-zip.org) (free; WinRAR can't open this kind of setup file). The folder `brimtail-source` holds all of this source code, file by file. You also find it in the folder Brimtail is installed in. These are made from it:

- `core\main.mjs`: the core, which does the work (readable JavaScript)
- `mcp\index.js`: the connection to the agents (readable JavaScript)
- `brimtail-studio.exe`: the window, compiled from [the Rust code](apps/desktop/src-tauri/src) and the pages in [apps/desktop/src](apps/desktop/src)

The rest comes from others: Node.js with npm, ONNX Runtime, Microsoft's Visual C++ files and the search AI. In their file's **Properties > Digital Signatures** you can see that `node.exe` is signed by the OpenJS Foundation and `onnxruntime.dll` by Microsoft.

**Compare it with this code.** This proves that the program was really made from it:

1. Get the code of the same release (or use `brimtail-source` itself), and [build the installer yourself](#3-build-the-installer-yourself). Use the Node.js and Rust versions named on the Releases page.
2. Compare every file in the downloaded installer with yours:

    ```powershell
    npm run check:installer -- "$HOME\Downloads\Brimtail.Studio_1.0.0_x64-setup.exe"
    ```

It needs 7-Zip, and never runs the installer. You can also give it the folder Brimtail is installed in. It names every file that is different, missing or extra, the source files too. Other versions of the build tools give differences too, mostly in `brimtail-studio.exe` and the Visual C++ files.

It compares the files, not the installer's own steps (where it puts them, shortcuts, uninstalling). Those are in [installer.nsi](apps/desktop/src-tauri/installer/installer.nsi).

### Update, repair or uninstall

- **Update:** close Brimtail and run the newer installer. Your projects, chats, memories and settings stay.
- **Repair:** run the installer of the version you have.
- **Uninstall:** use Windows Settings. Your chats and memories stay unless you tick the box to delete them. Claude Code and Codex are removed only if Brimtail installed them and you leave that box ticked. Your project folders always stay.

## Info

### What it is

You make a project and pick its folder. Then you tell the agents what you want in Agent Chat. They make a plan, split the work, do it in that folder and check each other's part. What they learn is saved in the project's memory, so the next task starts with it.

- **Local:** your projects, chats and memories stay on your PC. There is no Brimtail account, no server and no tracking.
- **Your own accounts:** Brimtail uses the Claude Code and Codex you are signed in to. What an agent reads is sent to Anthropic or OpenAI, as it is without Brimtail.
- **Separate projects:** an agent only ever reaches the project its key belongs to.
- **You decide:** agents don't start by themselves until you turn that on.

### Features

The [docs](https://brimtail.gitbook.io/brimtail-docs) have a page on each of these, and on skills, rules and settings.

| Feature | What it does |
|---|---|
| **Agent Chat and Team** | The agents plan together, review each other's work and ask you when a decision is yours |
| **Managed mode** | Starts an agent when there is something to do, within limits you set. Off until you turn it on |
| **Emergency stop** | Ends every agent run at once |
| **Memory Vault** | What the agents learned, searchable. Notes can be locked with a password |
| **Knowledge Graph and Canvas** | See how memories link together, and lay out ideas on boards |
| **Task Manager, Artifacts and Project Health** | The work, the evidence and the test results |
| **Time Machine** | Snapshots of a project's folder, with compare and restore |
| **Usage Monitor** | What is left of your Claude and Codex usage, and when it resets |
| **Connect existing chat** | Brings an earlier Claude Code or Codex chat into a project |
| **Web Preview, Terminal, File Explorer and Scheduled Jobs** | The tools around your project, in one window |
| **Blender and Roblox Studio bridges** | Lets agents work in those programs. Off until you turn them on. See [docs/BRIDGES.md](docs/BRIDGES.md) |

### Search by meaning (optional)

Memory search works by words right away. To also find memories by meaning, Brimtail uses a small AI model that runs on your PC: **bge-small-en-v1.5** by BAAI (MIT license, about 35 MB). It isn't in this source code.

The installer offers it. Skipped it, or built the app yourself? Press **Add the search AI** in Settings. Brimtail then downloads it from [Hugging Face](https://huggingface.co/Xenova/bge-small-en-v1.5) (a version of [BAAI/bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5) that this app can run) and checks that it's exactly the right file.

## Repository layout

```
apps/desktop/           # The window: pages, app shell and installer
services/core/          # The engine: projects, memories, tasks, agents and rules
services/mcp-server/    # How Claude Code and Codex talk to the engine
packages/shared-types/  # Types that all parts use
scripts/                # Building, and the list of licenses
tests/                  # Tests for the screens
docs/                   # Bridges and chat formats
```

## For developers

Only needed if you want to change Brimtail's code. To just use the app, see [Get started](#get-started).

The screens in a browser, at http://127.0.0.1:1420:

```powershell
npm run dev
```

The real window:

```powershell
npm run tauri:dev -w apps/desktop
```

Before you send a change:

```powershell
npm test
npm run typecheck
```

A few tests need Python. The two for search by meaning are skipped without the model. After adding or updating a package, run `npm run licenses` to make the list of licenses again.

If you open this source folder as a project in Brimtail, it writes its own files here, and one of them can hold a live key. `.gitignore` keeps them out of what you publish.

## Reporting bugs

Found something that doesn't work? File a [GitHub issue](https://github.com/Brimtail/Brimtail-Studio/issues). Say what you did and what happened. Never put passwords, keys or private files in an issue: everyone can read it.

Found a security problem? Please follow [SECURITY.md](SECURITY.md) instead.

## Data and privacy

Everything is in `%LOCALAPPDATA%\BrimtailStudio` on your PC, never in this folder. Every version of Brimtail on your PC uses that same data. To try something with separate, empty data, set `BRIMTAIL_DATA_DIR` to another folder first.

By itself, the app only goes online to look for new versions: its own on GitHub (you can switch that off) and those of Claude Code and Codex on npm.

## License

Brimtail Studio is source available under the MIT License with the Commons Clause. You can use it, change it and share it for free, including at work. You can't sell it. See [LICENSE](LICENSE) for the full terms.

Please don't use the Brimtail name or logo for your own version.

Other people's software that Brimtail uses keeps its own licenses. They are all in [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt), and in the app under Settings, **Credits and licenses**.

## Legal notice

- **Independent:** Brimtail Studio isn't made by, affiliated with, endorsed by or sponsored by Anthropic, OpenAI, Roblox, Blender, Rojo, or any other company or project whose AI, app or service it works with, now or later.
- **Names:** Claude, Claude Code, Codex, ChatGPT, Roblox, Blender and other product names, logos and trademarks belong to their owners. They are used here only to say what Brimtail works with.
- **Your accounts:** you use those products with your own accounts, under their own terms and prices. Following their terms is up to you.
- **AI makes mistakes:** agents can write wrong code, or change or delete files. Check their work and keep your own backups. Brimtail comes as is, without any warranty (see [LICENSE](LICENSE)).
