// Windows only: what Brimtail can see and do with another app's window. Used for two things: knowing
// whether Roblox Studio is minimized (bridges.ts), and the computer control you approve (computer.ts).
// One hidden PowerShell process does the work: it reads one JSON request per line and answers with
// one line. It closes by itself when it isn't used for a few minutes.
//
// Every click, key and scroll is checked right before it happens: the app you approved must be the
// window in front, and the spot must belong to it. Pictures hold only that app's own windows, never
// what else is on the screen.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

export const HELPER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding($false)))
Add-Type -AssemblyName System.Drawing
$canName = $true
try { Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes } catch { $canName = $false }
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public class Win {
  public long id; public int pid; public string title; public bool minimized; public int x, y, w, h;
}
public static class BtWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUT { public uint size; public uint time; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSE { public int dx, dy; public int data; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEY { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSE m; [FieldOffset(0)] public KEY k; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] i, int size);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUT i);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);
  [DllImport("user32.dll")] static extern short VkKeyScan(char c);
  public static void Init() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {} }

  public static List<Win> Windows(int[] pids) {
    var want = new HashSet<int>(pids);
    var list = new List<Win>();
    EnumWindows((h, p) => {
      int pid; GetWindowThreadProcessId(h, out pid);
      if (!want.Contains(pid) || !IsWindowVisible(h)) return true;
      int cloaked = 0; try { DwmGetWindowAttribute(h, 14, out cloaked, 4); } catch {}
      if (cloaked != 0) return true;
      RECT r; GetWindowRect(h, out r);
      bool min = IsIconic(h);
      if (!min && (r.R - r.L < 8 || r.B - r.T < 8)) return true;
      var s = new StringBuilder(300); GetWindowText(h, s, 300);
      list.Add(new Win { id = h.ToInt64(), pid = pid, title = s.ToString(), minimized = min, x = r.L, y = r.T, w = r.R - r.L, h = r.B - r.T });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  /** The app's own windows, drawn one over the other from the back: nothing of other apps gets in. */
  public static string Shot(long[] ids, int x, int y, int w, int h, double scale) {
    using (var all = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(all)) {
        g.Clear(Color.FromArgb(40, 40, 40));
        for (int i = ids.Length - 1; i >= 0; i--) {
          RECT r; if (!GetWindowRect(new IntPtr(ids[i]), out r)) continue;
          int ww = r.R - r.L, hh = r.B - r.T;
          if (ww < 1 || hh < 1) continue;
          using (var one = new Bitmap(ww, hh, PixelFormat.Format32bppArgb)) {
            using (var og = Graphics.FromImage(one)) {
              IntPtr dc = og.GetHdc();
              try { PrintWindow(new IntPtr(ids[i]), dc, 2); } finally { og.ReleaseHdc(dc); }
            }
            g.DrawImage(one, r.L - x, r.T - y, ww, hh);
          }
        }
      }
      using (var small = new Bitmap((int)Math.Round(w * scale), (int)Math.Round(h * scale), PixelFormat.Format24bppRgb)) {
        using (var g = Graphics.FromImage(small)) {
          g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
          g.DrawImage(all, 0, 0, small.Width, small.Height);
        }
        ImageCodecInfo jpg = null;
        foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpg = c;
        var p = new EncoderParameters(1); p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 82L);
        using (var m = new MemoryStream()) { small.Save(m, jpg, p); return Convert.ToBase64String(m.ToArray()); }
      }
    }
  }

  static uint lastOwn = 0;
  /** Milliseconds since you last touched the mouse or keyboard (-1 = the last touch was Brimtail's own). */
  public static long UserIdle() {
    var i = new LASTINPUT(); i.size = (uint)Marshal.SizeOf(i);
    if (!GetLastInputInfo(ref i)) return -1;
    if (lastOwn != 0 && unchecked((int)(i.time - lastOwn)) <= 60) return -1;
    return unchecked((uint)Environment.TickCount - i.time);
  }
  static void Own() { Thread.Sleep(15); var i = new LASTINPUT(); i.size = (uint)Marshal.SizeOf(i); if (GetLastInputInfo(ref i)) lastOwn = i.time; }

  public static int FrontPid() { int pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return pid; }
  public static int PidAt(int x, int y) { int pid; GetWindowThreadProcessId(WindowFromPoint(new POINT { X = x, Y = y }), out pid); return pid; }

  /** Puts the app in front. True when it really is. */
  public static bool Front(long id, int pid) {
    var h = new IntPtr(id);
    if (IsIconic(h)) ShowWindow(h, 9);
    if (FrontPid() == pid) return true;
    int other; uint front = GetWindowThreadProcessId(GetForegroundWindow(), out other);
    uint me = GetCurrentThreadId();
    AttachThreadInput(me, front, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    AttachThreadInput(me, front, false);
    for (int i = 0; i < 10 && FrontPid() != pid; i++) Thread.Sleep(40);
    return FrontPid() == pid;
  }

  static void Send(params INPUT[] i) {
    if (SendInput((uint)i.Length, i, Marshal.SizeOf(typeof(INPUT))) != i.Length) throw new Exception("Windows refused the input (the app may run as administrator)");
    Own();
  }
  static INPUT M(uint flags, int data) { var i = new INPUT(); i.type = 0; i.u.m.flags = flags; i.u.m.data = data; return i; }
  static INPUT K(ushort vk, ushort scan, uint flags) { var i = new INPUT(); i.type = 1; i.u.k.vk = vk; i.u.k.scan = scan; i.u.k.flags = flags; return i; }
  public static void Move(int x, int y) { SetCursorPos(x, y); Own(); Thread.Sleep(60); }
  public static void Click(bool right, int times) {
    for (int n = 0; n < times; n++) { Send(M(right ? 8u : 2u, 0)); Thread.Sleep(30); Send(M(right ? 16u : 4u, 0)); Thread.Sleep(50); }
  }
  public static void Scroll(int ticks) { Send(M(0x800, ticks * 120)); }
  public static void Char(char c) {
    if (c == '\n') { Press(new ushort[0], 13); return; }
    if (c == '\t') { Press(new ushort[0], 9); return; }
    Send(K(0, c, 4), K(0, c, 6));
  }
  public static void Press(ushort[] mods, ushort key) {
    var l = new List<INPUT>();
    foreach (var m in mods) l.Add(K(m, 0, 0));
    l.Add(K(key, 0, 0)); l.Add(K(key, 0, 2));
    for (int i = mods.Length - 1; i >= 0; i--) l.Add(K(mods[i], 0, 2));
    Send(l.ToArray());
  }
  public static ushort KeyOf(char c) { return (ushort)(VkKeyScan(c) & 0xff); }
}
'@
[BtWin]::Init()
$KEYS = @{ enter=13; return=13; tab=9; escape=27; esc=27; space=32; backspace=8; delete=46; insert=45; home=36; end=35; pageup=33; pagedown=34; left=37; up=38; right=39; down=40 }
1..12 | ForEach-Object { $KEYS["f$_"] = 111 + $_ }
$MODMAP = @{ ctrl=17; control=17; shift=16; alt=18 }

function Get-AppPids($exe) { @(Get-Process -Name $exe -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) }
function Get-AppWindows($exe) { $p = Get-AppPids $exe; if ($p.Count -eq 0) { return @() } ; return @([BtWin]::Windows([int[]]$p)) }
# The control's name and those just around it, as Windows' accessibility gives them ("" when the app has none).
function Get-NameAt($x, $y) {
  if (-not $canName) { return '' }
  try {
    $e = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($x, $y)))
    $out = @()
    $walk = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    for ($i = 0; $i -lt 3 -and $e; $i++) {
      $t = $e.Current.ControlType.ProgrammaticName
      if ($i -gt 0 -and $t -match 'Window|Pane|Document|Custom') { break }
      if ($e.Current.Name) { $out += $e.Current.Name }
      $e = $walk.GetParent($e)
    }
    $s = ($out -join ' / '); return $s.Substring(0, [Math]::Min(200, $s.Length))
  } catch { return '' }
}
function Assert-Front($r) {
  $w = @(Get-AppWindows $r.exe)
  if ($w.Count -eq 0) { throw "NOTOPEN" }
  $main = $w | Where-Object { $_.id -eq $r.window } | Select-Object -First 1
  if (-not $main) { throw "MOVED" }
  # A dialog of the app may be the one in front: that counts, it's the same app.
  if (-not [BtWin]::Front($main.id, $main.pid)) { throw "NOTFRONT" }
  # The window on top, when it's a dialog: "Publish game" isn't clicked through.
  $top = $w | Select-Object -First 1
  if ($r.stop -and $top.id -ne $main.id -and $top.title -match $r.stop) {
    if (-not ($r.action -eq 'press' -and "$($r.value)" -match '^(escape|esc)$')) { throw "STOP:$($top.title)" }
  }
}
function Invoke-Request($r) {
  switch ($r.op) {
    'apps' {
      return @{ apps = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object {
        $d = ''; try { $d = $_.MainModule.FileVersionInfo.FileDescription } catch {}
        @{ exe = $_.ProcessName; title = $_.MainWindowTitle; name = "$d" } }) }
    }
    'calm' { $idle = [BtWin]::UserIdle(); return @{ calm = ($idle -lt 0 -or $idle -ge 1500) } }
    'windows' { return @{ windows = @(Get-AppWindows $r.exe) } }
    'look' {
      $w = @(Get-AppWindows $r.exe)
      if ($w.Count -eq 0) { throw "NOTOPEN" }
      $main = $w | Sort-Object { if ($_.minimized) { [int]::MaxValue } else { $_.w * $_.h } } -Descending | Select-Object -First 1
      if ($main.minimized) { [void][BtWin]::Front($main.id, $main.pid); Start-Sleep -Milliseconds 600; $w = @(Get-AppWindows $r.exe); $main = $w | Where-Object { $_.id -eq $main.id } | Select-Object -First 1 }
      $on = @($w | Where-Object { -not $_.minimized -and $_.pid -eq $main.pid })
      $x = ($on | ForEach-Object { $_.x } | Measure-Object -Minimum).Minimum; $y = ($on | ForEach-Object { $_.y } | Measure-Object -Minimum).Minimum
      $x2 = ($on | ForEach-Object { $_.x + $_.w } | Measure-Object -Maximum).Maximum; $y2 = ($on | ForEach-Object { $_.y + $_.h } | Measure-Object -Maximum).Maximum
      $ww = [Math]::Min(7680, $x2 - $x); $hh = [Math]::Min(4320, $y2 - $y)
      $scale = [Math]::Min(1.0, [double]$r.max / [Math]::Max($ww, $hh))
      $pic = [BtWin]::Shot([long[]]@($on | ForEach-Object { $_.id }), $x, $y, $ww, $hh, $scale)
      return @{ window = $main.id; title = $main.title; titles = @($on | ForEach-Object { $_.title } | Where-Object { $_ }); x = $x; y = $y; w = $ww; h = $hh; scale = $scale; rect = "$($main.x),$($main.y),$($main.w),$($main.h)"; image = $pic }
    }
    'act' {
      if (-not $r.force) { $idle = [BtWin]::UserIdle(); if ($idle -ge 0 -and $idle -lt 1500) { if ((Get-AppPids $r.exe) -contains [BtWin]::FrontPid()) { throw "BUSYHERE" }; throw "BUSY" } }
      $now = @(Get-AppWindows $r.exe | Where-Object { $_.id -eq $r.window })
      if ($now.Count -eq 0) { throw "MOVED" }
      if (-not $now[0].minimized -and "$($now[0].x),$($now[0].y),$($now[0].w),$($now[0].h)" -ne $r.rect) { throw "MOVED" }
      Assert-Front $r
      $app = $now[0].pid; $name = ''
      if ($r.PSObject.Properties['x']) {
        if ([BtWin]::PidAt($r.x, $r.y) -ne $app) { throw "NOTTHERE" }
        [BtWin]::Move($r.x, $r.y)
        $name = Get-NameAt $r.x $r.y
        if ($r.stop -and $name -match $r.stop) { throw "STOP:$name" }
        if ([BtWin]::PidAt($r.x, $r.y) -ne $app -or [BtWin]::FrontPid() -ne $app) { throw "NOTTHERE" }
      }
      switch ($r.action) {
        'click' { [BtWin]::Click($false, 1) }
        'double_click' { [BtWin]::Click($false, 2) }
        'right_click' { [BtWin]::Click($true, 1) }
        'hover' { }
        'scroll' { [BtWin]::Scroll([int]$r.value) }
        'type' { foreach ($c in ([string]$r.value).ToCharArray()) { if ([BtWin]::FrontPid() -ne $app) { throw "NOTFRONT" }; [BtWin]::Char($c) } }
        'press' {
          $parts = @(([string]$r.value).ToLower() -split '\+' | ForEach-Object { $_.Trim() })
          $k = $parts[-1]; $mods = @(); if ($parts.Count -gt 1) { $mods = @($parts[0..($parts.Count - 2)] | ForEach-Object { if (-not $MODMAP.ContainsKey($_)) { throw "KEY" }; $MODMAP[$_] }) }
          $code = if ($KEYS.ContainsKey($k)) { $KEYS[$k] } elseif ($k.Length -eq 1) { [BtWin]::KeyOf([char]$k) } else { throw "KEY" }
          [BtWin]::Press([uint16[]]$mods, [uint16]$code)
        }
        default { throw "ACTION" }
      }
      return @{ on = $name }
    }
  }
  throw "OP"
}
[Console]::Out.WriteLine('{"ready":true}')
while ($null -ne ($line = $stdin.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $r = $null; $out = $null
  try {
    $r = $line | ConvertFrom-Json
    $out = Invoke-Request $r
    $out.id = $r.id; $out.ok = $true
  } catch { $id = $null; if ($r) { $id = $r.id }; $out = @{ id = $id; ok = $false; error = "$($_.Exception.Message)" } }
  [Console]::Out.WriteLine((ConvertTo-Json $out -Compress -Depth 5))
}
`;

export interface AppWindow {
  id: number;
  pid: number;
  title: string;
  minimized: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Look {
  window: number;
  title: string;
  titles: string[];
  x: number;
  y: number;
  w: number;
  h: number;
  scale: number;
  rect: string;
  image: string;
}
export interface Act {
  exe: string;
  window: number;
  rect: string;
  action: string;
  x?: number;
  y?: number;
  value?: string | number;
  /** Controls and dialogs whose name matches this are never used (a regular expression). */
  stop?: string;
}
/** What the rest of Brimtail uses; the tests bring their own. */
export interface WindowHost {
  apps(): Promise<{ exe: string; title: string; name: string }[]>;
  windows(exe: string): Promise<AppWindow[]>;
  look(exe: string, max: number): Promise<Look>;
  act(a: Act): Promise<{ on: string }>;
  /** You haven't touched the mouse or keyboard for a moment. */
  calm(): Promise<boolean>;
  close(): void;
}

const IDLE_MS = 3 * 60_000;

export class PowerShellHost implements WindowHost {
  private p: ChildProcessWithoutNullStreams | null = null;
  private n = 0;
  private waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void; timer: NodeJS.Timeout }>();
  private idle: NodeJS.Timeout | null = null;

  constructor(private dir: string) {}

  private start() {
    if (this.p) return this.p;
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, "window-helper.ps1");
    // (With a byte order mark: Windows PowerShell reads the file as UTF-8 only then.)
    fs.writeFileSync(file, `\ufeff${HELPER_SCRIPT}`, "utf8");
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { windowsHide: true });
    this.p = p;
    const gone = (why: string) => {
      if (this.p === p) this.p = null;
      else return;
      for (const [, w] of this.waiting) clearTimeout(w.timer), w.no(new Error(why));
      this.waiting.clear();
    };
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d).slice(-500)));
    p.stdin.on("error", () => {});
    p.on("error", (e) => gone(e.message));
    p.on("close", () => gone(err.trim() || "The window helper stopped"));
    createInterface({ input: p.stdout }).on("line", (l) => {
      let m: any;
      try {
        m = JSON.parse(l);
      } catch {
        return;
      }
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      clearTimeout(w.timer);
      m.ok ? w.ok(m) : w.no(new Error(m.error || "The window helper failed"));
    });
    return p;
  }

  private ask(req: Record<string, unknown>, timeoutMs = 30_000): Promise<any> {
    if (process.platform !== "win32") return Promise.reject(new Error("Only on Windows"));
    const p = this.start();
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), IDLE_MS);
    this.idle.unref();
    const id = ++this.n;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        no(new Error("The window helper didn't answer in time"));
        this.close(); // whatever it was doing, it doesn't go on
      }, timeoutMs);
      this.waiting.set(id, { ok, no, timer });
      p.stdin.write(JSON.stringify({ id, ...req }) + "\n");
    });
  }

  apps = async () => (await this.ask({ op: "apps" })).apps ?? [];
  windows = async (exe: string) => (await this.ask({ op: "windows", exe })).windows ?? [];
  look = (exe: string, max: number) => this.ask({ op: "look", exe, max }) as Promise<Look>;
  act = (a: Act) => this.ask({ op: "act", ...a }) as Promise<{ on: string }>;
  calm = async () => !!(await this.ask({ op: "calm" })).calm;
  /** Also the way to stop at once: whatever it's in the middle of ends with it. */
  close() {
    if (this.idle) clearTimeout(this.idle);
    const p = this.p;
    this.p = null;
    for (const [, w] of this.waiting) clearTimeout(w.timer), w.no(new Error("Stopped"));
    this.waiting.clear();
    p?.kill();
  }
}

let host: WindowHost | null = null;
export const setWindowHost = (h: WindowHost | null) => {
  host?.close();
  host = h;
};
/** Null when this isn't Windows or (in tests) nobody set one. */
export const windowHost = () => host;
