// The agents' test browser: private web views inside Brimtail itself. The studio core (which decides who
// may do what) asks for a view and sends it DevTools commands over the pipes it already shares with
// this program, so there is no open port anyone else could use. A view:
//   - never touches the browsers installed on this PC (own engine process, private mode, own empty
//     folder in the temp directory that is deleted when it closes);
//   - only opens local addresses, and unless the user allows agents the internet, can't reach it;
//   - is never shown as a window: Brimtail shows a live picture of it.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::ChildStdin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

pub const PREFIX: &str = "test-browser-";
const COMMAND: &str = "BRIMTAIL_BROWSER ";

/// Answers to the core. Dropping the sender closes the core's stdin, which tells it to exit.
#[derive(Default)]
pub struct ToCore(pub Mutex<Option<Sender<String>>>);
#[derive(Default)]
pub struct Views(Mutex<HashMap<String, PathBuf>>);

static COUNT: AtomicU32 = AtomicU32::new(0);

/// A writer thread, so a slow core never holds up the window.
pub fn connect(app: &tauri::AppHandle, mut stdin: ChildStdin) {
    let (tx, rx) = channel::<String>();
    *app.state::<ToCore>().0.lock().unwrap() = Some(tx);
    std::thread::spawn(move || {
        for line in rx {
            if stdin.write_all(line.as_bytes()).and_then(|_| stdin.write_all(b"\n")).and_then(|_| stdin.flush()).is_err() {
                break;
            }
        }
    });
}

fn send(app: &tauri::AppHandle, v: Value) {
    if let Some(tx) = app.state::<ToCore>().0.lock().unwrap().as_ref() {
        let _ = tx.send(v.to_string());
    }
}

fn reply(app: &tauri::AppHandle, id: u64, r: Result<Value, String>) {
    send(
        app,
        match r {
            Ok(v) => json!({ "id": id, "ok": true, "result": v }),
            Err(e) => json!({ "id": id, "ok": false, "error": e }),
        },
    );
}

fn base() -> PathBuf {
    std::env::temp_dir().join("brimtail-test-browser")
}

/// Folders a crash left behind (one still in use can't be deleted, so it's left alone).
pub fn clean_leftovers() {
    std::thread::spawn(|| {
        if let Ok(list) = std::fs::read_dir(base()) {
            for e in list.flatten() {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    });
}

/// The engine lets go of its folder a moment after the view closes.
fn forget(dir: PathBuf) {
    std::thread::spawn(move || {
        for _ in 0..150 {
            if std::fs::remove_dir_all(&dir).is_ok() || !dir.exists() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
    });
}

fn local(url: &tauri::Url) -> bool {
    match url.scheme() {
        "about" => url.as_str() == "about:blank",
        "http" | "https" => matches!(url.host_str(), Some("127.0.0.1") | Some("localhost") | Some("[::1]")),
        _ => false,
    }
}

/// One line from the core. Returns false when it isn't meant for the browser.
pub fn handle(app: &tauri::AppHandle, line: &str) -> bool {
    let Some(body) = line.strip_prefix(COMMAND) else { return false };
    let Ok(cmd) = serde_json::from_str::<Value>(body) else { return true };
    let id = cmd["id"].as_u64().unwrap_or(0);
    let view = cmd["view"].as_str().unwrap_or("").to_string();
    if view.is_empty() || !view.chars().all(|c| c.is_ascii_alphanumeric()) {
        reply(app, id, Err("Bad view name".into()));
        return true;
    }
    let app = app.clone();
    match cmd["op"].as_str() {
        Some("open") => {
            std::thread::spawn(move || {
                let r = open(&app, &view, cmd["internet"].as_bool().unwrap_or(false), &cmd["events"]);
                if r.is_err() {
                    close(&app, &view);
                }
                reply(&app, id, r);
            });
        }
        Some("close") => {
            close(&app, &view);
            reply(&app, id, Ok(Value::Null));
        }
        Some("cdp") => call(&app, id, &view, &cmd),
        _ => reply(&app, id, Err("Unknown command".into())),
    }
    true
}

fn open(app: &tauri::AppHandle, view: &str, internet: bool, events: &Value) -> Result<Value, String> {
    let dir = base().join(format!("{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.state::<Views>().0.lock().unwrap().insert(view.to_string(), dir.clone());
    // Keeps drawing and running while Brimtail is minimized or in the tray; silent. Everything that isn't
    // this PC goes to a proxy that doesn't exist (local addresses never use a proxy).
    let mut args = String::from(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion \
         --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling --mute-audio",
    );
    if !internet {
        args.push_str(" --proxy-server=http://127.0.0.1:9 --force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    }
    let win = WebviewWindowBuilder::new(app, format!("{PREFIX}{view}"), WebviewUrl::External("about:blank".parse().unwrap()))
        .title("Brimtail test browser")
        .inner_size(1280.0, 800.0)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .incognito(true)
        .data_directory(dir)
        .additional_browser_args(&args)
        .on_navigation(local)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .build()
        .map_err(|e| e.to_string())?;
    let names: Vec<String> = events.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    listen(app, &win, view, names)?;
    Ok(Value::Null)
}

fn close(app: &tauri::AppHandle, view: &str) {
    if let Some(w) = app.get_webview_window(&format!("{PREFIX}{view}")) {
        let _ = w.destroy();
    }
    let dir = app.state::<Views>().0.lock().unwrap().remove(view);
    if let Some(d) = dir {
        forget(d);
    }
}

/// Brimtail is closing: the views go first, and Brimtail waits a moment (4 s at most) for the engine to let
/// go of their folders, so nothing is left on disk. True = don't exit yet, it exits by itself after.
pub fn wipe_before_exit(app: &tauri::AppHandle) -> bool {
    static STAGE: AtomicU32 = AtomicU32::new(0); // 0 = not started, 1 = wiping, 2 = done
    match STAGE.load(Ordering::SeqCst) {
        1 => return true, // closing the last view asks to exit once more
        2 => return false,
        _ => {}
    }
    let mine = format!("{}-", std::process::id());
    let left = move || {
        std::fs::read_dir(base())
            .map(|l| l.flatten().any(|e| e.file_name().to_string_lossy().starts_with(&mine)))
            .unwrap_or(false)
    };
    if !left() {
        return false;
    }
    STAGE.store(1, Ordering::SeqCst);
    close_all(app);
    let app = app.clone();
    std::thread::spawn(move || {
        for _ in 0..40 {
            if !left() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        STAGE.store(2, Ordering::SeqCst);
        app.exit(0);
    });
    true
}

pub fn close_all(app: &tauri::AppHandle) {
    let all: Vec<String> = app.state::<Views>().0.lock().unwrap().keys().cloned().collect();
    for v in all {
        close(app, &v);
    }
}

#[cfg(windows)]
fn listen(app: &tauri::AppHandle, win: &tauri::WebviewWindow, view: &str, names: Vec<String>) -> Result<(), String> {
    use webview2_com::{take_pwstr, DevToolsProtocolEventReceivedEventHandler};
    use windows_core::{HSTRING, PWSTR};
    let (tx, rx) = channel::<Result<(), String>>();
    let (app, view) = (app.clone(), view.to_string());
    win.with_webview(move |w| {
        let r = (|| -> windows_core::Result<()> {
            let core = unsafe { w.controller().CoreWebView2()? };
            for name in names {
                let rec = unsafe { core.GetDevToolsProtocolEventReceiver(&HSTRING::from(name.as_str()))? };
                let (app, view) = (app.clone(), view.clone());
                let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut p = PWSTR::null();
                        unsafe { args.ParameterObjectAsJson(&mut p)? };
                        let params: Value = serde_json::from_str(&take_pwstr(p)).unwrap_or(Value::Null);
                        send(&app, json!({ "view": view, "event": name, "params": params }));
                    }
                    Ok(())
                }));
                let mut token = 0i64;
                unsafe { rec.add_DevToolsProtocolEventReceived(&handler, &mut token)? };
            }
            Ok(())
        })();
        let _ = tx.send(r.map_err(|e| e.to_string()));
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(15)).map_err(|_| "The test browser didn't start".to_string())?
}

#[cfg(windows)]
fn call(app: &tauri::AppHandle, id: u64, view: &str, cmd: &Value) {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows_core::HSTRING;
    let Some(win) = app.get_webview_window(&format!("{PREFIX}{view}")) else {
        return reply(app, id, Err("The test browser is closed".into()));
    };
    let method = cmd["method"].as_str().unwrap_or("").to_string();
    let params = if cmd["params"].is_object() { cmd["params"].to_string() } else { "{}".into() };
    let a = app.clone();
    let r = win.with_webview(move |w| {
        let done = a.clone();
        let r = (|| -> windows_core::Result<()> {
            let core = unsafe { w.controller().CoreWebView2()? };
            let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |res, out| {
                let v: Value = serde_json::from_str(&out).unwrap_or(Value::Null);
                reply(
                    &done,
                    id,
                    match res {
                        Ok(()) => Ok(v),
                        Err(e) => Err(v["message"].as_str().map(String::from).unwrap_or_else(|| e.to_string())),
                    },
                );
                Ok(())
            }));
            unsafe { core.CallDevToolsProtocolMethod(&HSTRING::from(method.as_str()), &HSTRING::from(params.as_str()), &handler) }
        })();
        if let Err(e) = r {
            reply(&a, id, Err(e.to_string()));
        }
    });
    if let Err(e) = r {
        reply(app, id, Err(e.to_string()));
    }
}

#[cfg(not(windows))]
fn listen(_: &tauri::AppHandle, _: &tauri::WebviewWindow, _: &str, _: Vec<String>) -> Result<(), String> {
    Err("The test browser needs Windows".into())
}
#[cfg(not(windows))]
fn call(app: &tauri::AppHandle, id: u64, _: &str, _: &Value) {
    reply(app, id, Err("The test browser needs Windows".into()));
}
