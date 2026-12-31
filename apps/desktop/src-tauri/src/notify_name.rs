// Windows shows a notification under the name and picture registered for the app that sends it. Without
// that, ours came up as "com.brimtailstudio.desktop" with an empty picture. This registers "Brimtail Studio"
// and the logo, for this Windows user only (nothing outside HKEY_CURRENT_USER is written).
use std::os::windows::process::CommandExt;
use std::process::Command;
use tauri::Manager;

const LOGO: &[u8] = include_bytes!("../../src/assets/logo-512.png");
const NO_WINDOW: u32 = 0x0800_0000;

pub fn register(app: &tauri::AppHandle) -> Result<(), String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let logo = dir.join("notification-logo.png");
    if std::fs::read(&logo).map(|b| b != LOGO).unwrap_or(true) {
        std::fs::write(&logo, LOGO).map_err(|e| e.to_string())?;
    }
    let key = format!(r"HKCU\Software\Classes\AppUserModelId\{}", app.config().identifier);
    let logo = logo.to_string_lossy().to_string();
    for (name, value) in [("DisplayName", "Brimtail Studio"), ("IconUri", logo.as_str()), ("IconBackgroundColor", "FF111116")] {
        let done = Command::new("reg.exe")
            .args(["add", &key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"])
            .creation_flags(NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?;
        if !done.status.success() {
            return Err(String::from_utf8_lossy(&done.stderr).trim().to_string());
        }
    }
    Ok(())
}
