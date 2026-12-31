// Brimtail Studio desktop shell.
// Starts the local studio core (Node) with a random per-launch admin secret, and hands
// {port, secret} to the UI only through a Tauri command (never via disk or URL).
#[cfg(windows)]
mod folder_picker;
#[cfg(windows)]
mod notify_name;
mod test_browser;

use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_notification::NotificationExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[derive(Clone, Serialize)]
struct Conn {
    port: u16,
    secret: String,
}

#[derive(Default)]
struct CoreState {
    conn: Mutex<Option<Conn>>,
    child: Mutex<Option<Child>>,
    error: Mutex<Option<String>>,
}

fn require_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main window may call this command.".into());
    }
    Ok(())
}

#[tauri::command]
fn core_connection(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, CoreState>,
) -> Result<Option<Conn>, String> {
    require_main(&window)?;
    if let Some(e) = state.error.lock().unwrap().clone() {
        return Err(e);
    }
    Ok(state.conn.lock().unwrap().clone())
}

/// Closing the window keeps Brimtail running in the tray (the user's "close_to_tray" setting).
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(false);

/// Tray menu items whose text changes.
struct TrayItems {
    status: MenuItem<tauri::Wry>,
    halt: MenuItem<tauri::Wry>,
}

/// Called by the UI with a one-line status, whether the emergency stop is on, and the close setting.
#[tauri::command]
fn tray_update(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    status: String,
    halted: bool,
    close_to_tray: bool,
) -> Result<(), String> {
    require_main(&window)?;
    CLOSE_TO_TRAY.store(close_to_tray, Ordering::Relaxed);
    if let Some(items) = app.try_state::<TrayItems>() {
        let line: String = status.chars().take(90).collect();
        items.status.set_text(line).map_err(|e| e.to_string())?;
        items
            .halt
            .set_text(if halted { "Resume agents (lift emergency stop)" } else { "Emergency stop" })
            .map_err(|e| e.to_string())?;
    }
    if let Some(tray) = app.tray_by_id("main") {
        let tip: String = format!("Brimtail Studio: {status}").chars().take(120).collect();
        let _ = tray.set_tooltip(Some(tip));
    }
    Ok(())
}

/// The "Choose a folder" button: File Explorer's window. Only the path you pick comes back.
#[tauri::command]
async fn pick_folder(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    require_main(&window)?;
    #[cfg(windows)]
    {
        let owner = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
        return tauri::async_runtime::spawn_blocking(move || folder_picker::pick(owner)).await.map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    Ok(None)
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Brimtail Studio", true, None::<&str>)?;
    let status = MenuItem::with_id(app, "status", "Agents: starting…", false, None::<&str>)?;
    let monitor = MenuItem::with_id(app, "monitor", "Agent Monitor", true, None::<&str>)?;
    let halt = MenuItem::with_id(app, "halt", "Emergency stop", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Brimtail Studio", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&open, &sep1, &status, &monitor, &halt, &sep2, &quit])?;
    let mut builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("Brimtail Studio")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "open" => show_main(app),
            "monitor" => {
                show_main(app);
                let _ = app.emit("tray", "monitor");
            }
            // The UI does the actual stop/resume (it holds the core connection) and confirms it.
            "halt" => {
                let _ = app.emit("tray", "toggle_halt");
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    app.manage(TrayItems { status, halt });
    Ok(())
}

fn random_secret() -> String {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf).expect("OS random number generator unavailable");
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Finds a bundled file: first in the installed app's resources, then (for
/// `--no-bundle` builds run from the repo) in the repo's build output.
fn resource(app: &tauri::AppHandle, rel: &str, repo_rel: &str) -> PathBuf {
    if let Ok(dir) = app.path().resource_dir() {
        let p = dir.join(rel);
        if p.exists() {
            return plain_path(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for dir in exe.ancestors().skip(1) {
            let p = dir.join(repo_rel);
            if p.exists() {
                return plain_path(p);
            }
        }
    }
    PathBuf::from(rel)
}

/// Windows may hand us verbatim paths (\\?\C:\...), which Node cannot open as a script.
fn plain_path(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => p,
    }
}

/// The oldest Node.js Brimtail runs on.
const OLDEST_NODE: u32 = 24;

/// The Node.js on this PC: the one Windows knows, or the one in its usual folder.
fn node_on_this_pc() -> Result<PathBuf, String> {
    let usual = std::env::var_os("ProgramFiles").map(|d| PathBuf::from(d).join("nodejs").join("node.exe"));
    let mut found = None;
    for node in std::iter::once(PathBuf::from("node")).chain(usual) {
        let mut cmd = Command::new(&node);
        cmd.arg("--version").stdin(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let Ok(out) = cmd.output() else { continue };
        let version = String::from_utf8_lossy(&out.stdout).trim().trim_start_matches('v').to_string();
        if version.split('.').next().and_then(|n| n.parse::<u32>().ok()).unwrap_or(0) >= OLDEST_NODE {
            return Ok(node);
        }
        if !version.is_empty() {
            found = Some(version);
        }
    }
    let what = match found {
        Some(v) => format!("Brimtail needs Node.js {OLDEST_NODE} or newer, and this PC has {v}."),
        None => "Brimtail needs Node.js to run, and it isn't on this PC (any more).".to_string(),
    };
    Err(format!("{what} Run the Brimtail Studio installer again: it adds a copy just for Brimtail. Or install Node.js from nodejs.org. Then open Brimtail again. Your projects and memories are still there."))
}

fn start_core(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<CoreState>();
    let secret = random_secret();
    let core = resource(app, "core/main.mjs", "services/core/dist/main.mjs");
    let shim = resource(app, "mcp/index.js", "services/mcp-server/dist/index.js");
    if !core.exists() {
        return Err(format!("Studio core not found at {}", core.display()));
    }
    // The installer adds a Node.js just for Brimtail (resources/node/node.exe) when the PC had none.
    // Otherwise, and for a build run from the repo, the one on this PC is used.
    let res = app.path().resource_dir().ok();
    let bundled_node = res.as_ref().map(|d| d.join("node").join("node.exe")).filter(|p| p.exists());
    let mut cmd = match &bundled_node {
        Some(p) => {
            let mut c = Command::new(plain_path(p.clone()));
            c.env("BRIMTAIL_OWN_NODE", "1");
            c
        }
        None => Command::new(node_on_this_pc()?),
    };
    // The semantic search model shipped with the installer (used when the data folder has none).
    if let Some(m) = res.as_ref().map(|d| d.join("models")).filter(|p| p.exists()) {
        cmd.env("BRIMTAIL_BUNDLED_MODELS", plain_path(m));
    }
    cmd.arg("--disable-warning=ExperimentalWarning")
        .arg(&core)
        .env("BRIMTAIL_ADMIN_SECRET", &secret)
        .env("BRIMTAIL_PORT", "0")
        .env("BRIMTAIL_MCP_SHIM", &shim)
        .env("BRIMTAIL_EXIT_ON_STDIN_CLOSE", "1")
        .env("BRIMTAIL_TEST_BROWSER", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Brimtail couldn't start Node.js ({e}). Run the Brimtail Studio installer again to repair it."))?;
    let stdout = child.stdout.take().expect("piped stdout");
    // The core's stdin carries the test browser's answers; closing it tells the core to exit.
    test_browser::connect(app, child.stdin.take().expect("piped stdin"));
    *state.child.lock().unwrap() = Some(child);

    let handle = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(port) = line.strip_prefix("BRIMTAIL_READY ") {
                if let Ok(port) = port.trim().parse::<u16>() {
                    let st = handle.state::<CoreState>();
                    *st.conn.lock().unwrap() = Some(Conn { port, secret: secret.clone() });
                }
            } else if let Some(why) = line.strip_prefix("BRIMTAIL_ERROR ") {
                *handle.state::<CoreState>().error.lock().unwrap() = Some(why.to_string());
            } else if !test_browser::handle(&handle, &line) {
                println!("[core] {line}");
            }
        }
        let st = handle.state::<CoreState>();
        if st.conn.lock().unwrap().is_none() {
            st.error.lock().unwrap().get_or_insert_with(|| "The studio core exited during startup.".into());
        }
    });
    Ok(())
}

fn stop_core(app: &tauri::AppHandle) {
    test_browser::close_all(app);
    drop(app.state::<test_browser::ToCore>().0.lock().unwrap().take()); // core exits when stdin closes
    if let Some(mut child) = app.state::<CoreState>().child.lock().unwrap().take() {
        let _ = child.wait_timeout_or_kill();
    }
}

trait WaitOrKill {
    fn wait_timeout_or_kill(&mut self) -> std::io::Result<()>;
}
impl WaitOrKill for Child {
    fn wait_timeout_or_kill(&mut self) -> std::io::Result<()> {
        // Up to 15 s: the core stops agent runs and preview servers (and waits for them) before it exits.
        for _ in 0..150 {
            if self.try_wait()?.is_some() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        self.kill()
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(CoreState::default())
        .manage(test_browser::ToCore::default())
        .manage(test_browser::Views::default())
        .invoke_handler(tauri::generate_handler![core_connection, tray_update, pick_folder])
        .setup(|app| {
            test_browser::clean_leftovers();
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    if let Err(e) = notify_name::register(&handle) {
                        eprintln!("[notifications] could not register the name and logo: {e}");
                    }
                });
            }
            // Clicking a notification brings Brimtail to the front.
            let handle = app.handle().clone();
            let _ = app.notification().on_action(move |_| show_main(&handle));
            if let Err(e) = start_core(app.handle()) {
                *app.state::<CoreState>().error.lock().unwrap() = Some(e);
            }
            if let Err(e) = build_tray(app.handle()) {
                eprintln!("[tray] could not create the tray icon: {e}");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Brimtail Studio")
        .run(|app, event| match event {
            RunEvent::WindowEvent { label, event: WindowEvent::CloseRequested { api, .. }, .. } if label == "main" && CLOSE_TO_TRAY.load(Ordering::Relaxed) => {
                api.prevent_close();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            // The hidden test browser views mustn't keep Brimtail running after its window is closed.
            RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } if label == "main" => app.exit(0),
            RunEvent::ExitRequested { api, .. } => {
                if test_browser::wipe_before_exit(app) {
                    api.prevent_exit();
                }
            }
            RunEvent::Exit => stop_core(app),
            _ => {}
        });
}
