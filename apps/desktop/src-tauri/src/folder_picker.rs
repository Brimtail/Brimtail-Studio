// Windows' own File Explorer window for choosing a project's folder.
use windows::core::w;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::UI::Shell::{
    FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
};

const CANCELLED: i32 = 0x8007_04C7_u32 as i32;

/// The chosen folder, or None when you cancel. Runs on its own thread, so Brimtail's window keeps working.
pub fn pick(owner: isize) -> Result<Option<String>, String> {
    std::thread::spawn(move || unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE).ok().map_err(|e| e.message())?;
        let folder = ask(HWND(owner as _));
        CoUninitialize();
        folder
    })
    .join()
    .map_err(|_| "The folder window stopped".to_string())?
}

unsafe fn ask(owner: HWND) -> Result<Option<String>, String> {
    let run = || -> windows::core::Result<Option<String>> {
        let d: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        d.SetOptions(d.GetOptions()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR)?;
        d.SetTitle(w!("Choose the folder for your project"))?;
        if let Err(e) = d.Show(Some(owner)) {
            return if e.code().0 == CANCELLED { Ok(None) } else { Err(e) };
        }
        let name = d.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
        let path = name.to_string().ok();
        CoTaskMemFree(Some(name.0 as _));
        Ok(path)
    };
    run().map_err(|e| e.message())
}
