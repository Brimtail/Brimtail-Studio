// What Brimtail suggests to set up for each kind of project (domains/setup.ts). Short and practical:
// what to do, and why it matters. `auto` = Brimtail can see for itself that it's done. `page` = where
// in Brimtail you do it.
export interface SetupItem {
  key: string;
  title: string;
  why: string;
  auto?: "folder" | "agents" | "requirements" | "preview" | "roblox" | "blender" | "blender_connected" | "rojo_folder" | "rojo_running";
  page?: string;
}

export const DEFAULT_SETUP: Record<string, SetupItem[]> = {
  rs_base: [
    { key: "folder", title: "Link the project's folder", why: "The agents work only inside this folder. Use a folder of its own, not one with your other files.", auto: "folder", page: "projects" },
    { key: "requirements", title: "Write down what you want", why: "In Requirements, in your own words. The agents read it at the start of every job, so they build what you have in mind.", auto: "requirements", page: "projects" },
    { key: "agents", title: "Switch the agents on", why: "Agent Monitor → Managed mode. Then they start by themselves when you send a message or a task is ready.", auto: "agents", page: "monitor" },
  ],
  rs_roblox: [
    { key: "rbx_save", title: "Make the game in Studio and save it to Roblox once", why: "File → Save to Roblox, and keep it private. Saving data and uploading models only work in a game that's on Roblox." },
    { key: "rbx_mcp", title: "Switch on Studio's MCP server", why: "In Studio's Assistant: the menu → MCP servers. This is how the agents see and build in Studio." },
    { key: "rbx_bridge", title: "Switch on the Roblox Studio bridge for this project", why: "Integrations → Bridges: on for the PC, and on for this project.", auto: "roblox", page: "integrations" },
    { key: "rbx_permissions", title: "Allow the MCP permissions, except publishing", why: "In Studio's MCP permissions, allow all and then switch off only the ones that publish. The agents need the ones for assets (read and write) and data stores (read and update). If it asks for a file folder, pick the project's folder." },
    { key: "rbx_api", title: "Game Settings → Security: allow Studio access to API services", why: "Without it, saving player data can't be tested in Studio." },
    { key: "rbx_mesh", title: "Game Settings → Security: allow the Mesh and Image APIs", why: "Needed for games that make pictures or meshes while they run, such as drawing games. Skip it if yours doesn't." },
    { key: "rbx_rojo_folder", title: "Set the Rojo folder", why: "Scripts live as files in this folder and Rojo puts them in Studio, so nothing gets lost and both agents can work on them.", auto: "rojo_folder", page: "integrations" },
    { key: "rbx_rojo_start", title: "Press Start Rojo", why: "Integrations → Bridges. Do this each time you start Brimtail and want to work on the game.", auto: "rojo_running", page: "integrations" },
    { key: "rbx_rojo_connect", title: "Press Connect in Studio's Rojo panel", why: "Plugins → Rojo → Connect, then Accept. Codex can do it for you if you agree when it asks." },
    { key: "rbx_window", title: "Keep Studio open and not minimized", why: "Other windows may be in front of it. Minimized, its view is black and the agents can't test. Brimtail tells you when that's the problem." },
    { key: "blender_bridge", title: "Making your own 3D models? Switch on the Blender bridge", why: "Integrations → Bridges. Skip it for a game made of parts only.", auto: "blender", page: "integrations" },
  ],
  rs_web: [
    { key: "web_preview", title: "Set the preview command", why: "On Web Preview, for example npm run dev. Then you and the agents see the site while it's being built. You can also do this after the first files are there.", auto: "preview", page: "preview" },
    { key: "web_node", title: "Check that Node.js is installed", why: "Almost every web project needs it. In the Terminal page, node --version shows a number if it is." },
    { key: "web_look", title: "Say what it should look like", why: "Put a few pictures or sites you like in the project's folder or the first message. The agents show you concepts to pick from." },
    { key: "web_sites", title: "Allow the websites the agents may use", why: "Skills → Allowed websites. They can only download packages and read docs from sites on that list.", page: "skills" },
  ],
  rs_app: [
    { key: "app_where", title: "Say where it should run", why: "Windows, Mac, phone or all of them: this decides what it's built with, and it's hard to change later." },
    { key: "app_tools", title: "Install the tools for that platform", why: "For example Rust and the C++ build tools for a Windows app, or Android Studio for Android. The agents tell you what's missing; installing is yours." },
    { key: "app_sites", title: "Allow the websites the agents may use", why: "Skills → Allowed websites. They can only download packages and read docs from sites on that list.", page: "skills" },
    { key: "app_accounts", title: "Keep store accounts and signing keys to yourself", why: "The agents never release the app. Don't put passwords or signing keys in the project's folder." },
  ],
  rs_3d: [
    { key: "blender_bridge", title: "Switch on the Blender bridge for this project", why: "Integrations → Bridges: on for the PC, and on for this project. This is how the agents see and build in Blender.", auto: "blender", page: "integrations" },
    { key: "art_server", title: "Open Blender and press Start Server", why: "In the 3D view press N → MCP → Start Server. Do this each time you open Blender. Codex can press it for you if you agree when it asks.", auto: "blender_connected" },
    { key: "art_file", title: "Save the .blend file in the project's folder", why: "Then it's part of the project and Brimtail keeps older versions." },
    { key: "art_style", title: "Say the style and where it will be used", why: "Realistic or low poly, and for a game, a film or a print: that decides how detailed the models should be. A few pictures help a lot." },
  ],
  rs_docs: [
    { key: "docs_reader", title: "Say who it's for and how long it should be", why: "In Requirements. It's the difference between a guide for beginners and a report for experts." },
    { key: "docs_example", title: "Add an example you like", why: "Put a text with the right tone and layout in the project's folder, so the agents can match it." },
    { key: "docs_sources", title: "Put your sources in the project's folder", why: "The agents only use what they can read. Websites have to be on the Allowed websites list on the Skills page.", page: "skills" },
    { key: "docs_format", title: "Say which file you need at the end", why: "For example Markdown, Word or PDF." },
  ],
};
