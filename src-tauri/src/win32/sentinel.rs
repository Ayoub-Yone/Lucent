//! Hidden top-level "sentinel" window running its own message loop.
//!
//! It owns everything that must react even when the webviews are wedged:
//! * global emergency hotkey Ctrl+Alt+Shift+R (RegisterHotKey)
//! * WM_QUERYENDSESSION / WM_ENDSESSION (logoff / shutdown) -> restore taskbar
//! * "TaskbarCreated" broadcast (Explorer restart) -> re-apply taskbar mode
//! * EVENT_SYSTEM_FOREGROUND WinEvent hook -> last external foreground window
//! * top-level window shown / hidden / renamed / (un)cloaked / (un)minimized WinEvent hooks -> `WindowsChanged`, debounced, so the
//!   dock re-lists its running apps when something changed instead of polling every 1.5 s
//! * opt-in Alt+Space search hotkey (`searchHotkey`), registered and released on this thread
//! * the work-area appbars of « Réserver l'espace » (appbar.rs), which need a thread that pumps messages

use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU8, AtomicU32, Ordering};

use once_cell::sync::OnceCell;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, RegisterHotKey, UnregisterHotKey, VK_SPACE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, EVENT_SYSTEM_FOREGROUND, GetMessageW,
    MSG, RegisterClassW, RegisterWindowMessageW, TranslateMessage, WINEVENT_OUTOFCONTEXT,
    WINEVENT_SKIPOWNPROCESS, WM_ENDSESSION, WM_HOTKEY, WM_QUERYENDSESSION, WNDCLASSW,
    WM_CLOSE, WS_EX_TOOLWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT, WS_POPUP, LWA_ALPHA,
    SetLayeredWindowAttributes, ShowWindow, SW_SHOWNOACTIVATE, DestroyWindow, PostThreadMessageW, WM_QUIT, WM_DEVICECHANGE,
    DEVICE_NOTIFY_WINDOW_HANDLE, PBT_POWERSETTINGCHANGE, WM_POWERBROADCAST, PostMessageW, SendMessageTimeoutW, SMTO_ABORTIFHUNG, WM_APP,
    GA_ROOT, GWL_EXSTYLE, GetAncestor, GetWindowLongPtrW, KillTimer, SetTimer, WM_TIMER,
};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Power::{POWERBROADCAST_SETTING, RegisterPowerSettingNotification, UnregisterPowerSettingNotification};

use super::brightness;

/// `dbt.h`: a device (here a volume, broadcast to every top-level window) arrived / was removed.
const DBT_DEVICEARRIVAL: u32 = 0x8000;
const DBT_DEVICEREMOVECOMPLETE: u32 = 0x8004;
use windows::core::w;

use super::taskbar;

pub const HOTKEY_RESTORE_ID: i32 = 0x4C42; // "LB"
pub const HOTKEY_SEARCH_ID: i32 = 0x4C53; // "LS"
pub const HOTKEY_REPORT_ID: i32 = 0x4C52; // "LR"
/// Apply the wanted appbars (`appbar::sync`) on this thread.
const WM_APP_APPBARS: u32 = WM_APP + 0x30;
/// Register (wParam 1) or release (0) Alt+Space on this thread: a hotkey belongs to the thread of its window.
const WM_APP_SEARCH_HOTKEY: u32 = WM_APP + 0x32;

// `winuser.h` WinEvent ids watched for the running-apps list. Destroy is not needed: a visible window is hidden
// (EVENT_OBJECT_HIDE) before it is destroyed, and a hidden one was never listed.

/// The dock shows which windows are minimized.
const EVENT_SYSTEM_MINIMIZESTART: u32 = 0x0016;
const EVENT_SYSTEM_MINIMIZEEND: u32 = 0x0017;
const EVENT_OBJECT_SHOW: u32 = 0x8002;
const EVENT_OBJECT_HIDE: u32 = 0x8003;
const EVENT_OBJECT_NAMECHANGE: u32 = 0x800C;
/// Store / UWP apps and windows on other virtual desktops come and go by (un)cloaking, not show / hide.
const EVENT_OBJECT_CLOAKED: u32 = 0x8017;
const EVENT_OBJECT_UNCLOAKED: u32 = 0x8018;
/// SetTimer id on the sentinel window: coalesces a burst of window events into one `WindowsChanged`.
const TIMER_WINDOWS_CHANGED: usize = 0x4C57; // "LW"
/// A window opening fires show, rename and cloak events within a few ms: one re-list per burst.
const WINDOWS_CHANGED_DEBOUNCE_MS: u32 = 300;

#[derive(Debug, Clone, Copy)]
pub enum SentinelEvent {
    EmergencyRestore,
    SessionEnding,
    /// WM_CLOSE (e.g. a graceful `taskkill`): restore and quit the whole app.
    CloseRequested,
    TaskbarRecreated,
    /// A volume arrived or left (WM_DEVICECHANGE): the USB widget re-lists its drives.
    DevicesChanged,
    /// The laptop panel's brightness changed outside Lucent (Fn keys, Windows' slider), in percent.
    BrightnessChanged(u32),
    ForegroundChanged(isize),
    /// A top-level window appeared, disappeared, was renamed or (un)minimized (debounced): the dock re-lists its running apps.
    WindowsChanged,
    /// Alt+Space (`searchHotkey`): open Lucent search.
    SearchHotkey,
    /// Ctrl+Alt+Shift+B: snapshot Lucent's state, then open the bug report.
    BugReportHotkey,
}

type Callback = Box<dyn Fn(SentinelEvent) + Send + Sync>;

static CALLBACK: OnceCell<Callback> = OnceCell::new();
static TASKBAR_CREATED_MSG: AtomicU32 = AtomicU32::new(0);
static LAST_EXTERNAL_FOREGROUND: AtomicIsize = AtomicIsize::new(0);
/// Sentinel thread id (0 = not running), for `stop`.
static THREAD_ID: AtomicU32 = AtomicU32::new(0);
/// The sentinel window (0 = not running yet), for messages from other threads.
static HWND_SENTINEL: AtomicIsize = AtomicIsize::new(0);
/// `searchHotkey` as last set, applied by the sentinel once it runs.
static SEARCH_WANTED: AtomicBool = AtomicBool::new(false);
/// 0 off, 1 registered, 2 another program holds Alt+Space (PowerToys Run, a launcher).
static SEARCH_STATE: AtomicU8 = AtomicU8::new(0);
/// A `WindowsChanged` timer is armed: later events of the same burst only ride on it.
static WINDOWS_CHANGED_PENDING: AtomicBool = AtomicBool::new(false);

/// Let the sentinel thread apply the wanted appbars (no-op until it runs; it syncs once at start).
pub fn post_appbar_sync() {
    let hwnd = HWND_SENTINEL.load(Ordering::SeqCst);
    if hwnd != 0 {
        unsafe {
            let _ = PostMessageW(Some(HWND(hwnd as *mut core::ffi::c_void)), WM_APP_APPBARS, WPARAM(0), LPARAM(0));
        }
    }
}

/// Register or release Alt+Space now (waits up to a second for the sentinel thread). See `search_hotkey_status`.
pub fn set_search_hotkey(on: bool) {
    SEARCH_WANTED.store(on, Ordering::SeqCst);
    let hwnd = HWND_SENTINEL.load(Ordering::SeqCst);
    if hwnd != 0 {
        unsafe {
            let _ = SendMessageTimeoutW(HWND(hwnd as *mut core::ffi::c_void), WM_APP_SEARCH_HOTKEY, WPARAM(on as usize), LPARAM(0), SMTO_ABORTIFHUNG, 1000, None);
        }
    }
}

/// "off" | "on" | "taken" (another program registered Alt+Space first).
pub fn search_hotkey_status() -> &'static str {
    match SEARCH_STATE.load(Ordering::SeqCst) {
        1 => "on",
        2 => "taken",
        _ => "off",
    }
}

/// Sentinel thread: (re-)register Alt+Space, or release it. NOREPEAT: holding the keys opens search once.
fn apply_search_hotkey(hwnd: HWND, on: bool) {
    unsafe {
        let _ = UnregisterHotKey(Some(hwnd), HOTKEY_SEARCH_ID);
    }
    let state = match on {
        false => 0,
        true if unsafe { RegisterHotKey(Some(hwnd), HOTKEY_SEARCH_ID, MOD_ALT | MOD_NOREPEAT, VK_SPACE.0 as u32) }.is_ok() => 1,
        true => 2,
    };
    SEARCH_STATE.store(state, Ordering::SeqCst);
}

/// Last foreground window that does not belong to lucent.
pub fn last_external_foreground() -> isize {
    LAST_EXTERNAL_FOREGROUND.load(Ordering::SeqCst)
}

fn dispatch(event: SentinelEvent) {
    if let Some(cb) = CALLBACK.get() {
        cb(event);
    }
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_HOTKEY if wparam.0 as i32 == HOTKEY_RESTORE_ID => {
            taskbar::restore();
            dispatch(SentinelEvent::EmergencyRestore);
            LRESULT(0)
        }
        WM_HOTKEY if wparam.0 as i32 == HOTKEY_REPORT_ID => {
            dispatch(SentinelEvent::BugReportHotkey);
            LRESULT(0)
        }
        WM_HOTKEY if wparam.0 as i32 == HOTKEY_SEARCH_ID => {
            dispatch(SentinelEvent::SearchHotkey);
            LRESULT(0)
        }
        WM_APP_APPBARS => {
            super::appbar::sync();
            LRESULT(0)
        }
        WM_APP_SEARCH_HOTKEY => {
            apply_search_hotkey(hwnd, wparam.0 != 0);
            LRESULT(0)
        }
        WM_QUERYENDSESSION => {
            taskbar::restore();
            dispatch(SentinelEvent::SessionEnding);
            LRESULT(1)
        }
        WM_ENDSESSION => {
            taskbar::restore();
            LRESULT(0)
        }
        WM_DEVICECHANGE if matches!(wparam.0 as u32, DBT_DEVICEARRIVAL | DBT_DEVICEREMOVECOMPLETE) => {
            dispatch(SentinelEvent::DevicesChanged);
            LRESULT(1)
        }
        WM_POWERBROADCAST if wparam.0 as u32 == PBT_POWERSETTINGCHANGE && lparam.0 != 0 => {
            let setting = unsafe { &*(lparam.0 as *const POWERBROADCAST_SETTING) };
            if setting.PowerSetting == brightness::VIDEO_CURRENT_BRIGHTNESS && setting.DataLength >= 4 {
                let value = unsafe { std::ptr::read_unaligned(setting.Data.as_ptr() as *const u32) };
                dispatch(SentinelEvent::BrightnessChanged(value.min(100)));
            }
            LRESULT(1)
        }
        WM_TIMER if wparam.0 == TIMER_WINDOWS_CHANGED => {
            let _ = unsafe { KillTimer(Some(hwnd), TIMER_WINDOWS_CHANGED) };
            WINDOWS_CHANGED_PENDING.store(false, Ordering::SeqCst);
            dispatch(SentinelEvent::WindowsChanged);
            LRESULT(0)
        }
        WM_CLOSE => {
            taskbar::restore();
            dispatch(SentinelEvent::CloseRequested);
            LRESULT(0)
        }
        _ => {
            let created = TASKBAR_CREATED_MSG.load(Ordering::SeqCst);
            if created != 0 && msg == created {
                dispatch(SentinelEvent::TaskbarRecreated);
                return LRESULT(0);
            }
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
    }
}

unsafe extern "system" fn foreground_hook(
    _hook: HWINEVENTHOOK,
    _event: u32,
    hwnd: HWND,
    id_object: i32,
    _id_child: i32,
    _thread: u32,
    _time: u32,
) {
    // OBJID_WINDOW == 0; WINEVENT_SKIPOWNPROCESS already filters lucent's own windows.
    if id_object == 0 && !hwnd.is_invalid() {
        LAST_EXTERNAL_FOREGROUND.store(hwnd.0 as isize, Ordering::SeqCst);
        dispatch(SentinelEvent::ForegroundChanged(hwnd.0 as isize));
    }
}

/// Top-level window shown, hidden, renamed, (un)cloaked or (un)minimized. Runs on the sentinel thread (out of context), so it
/// only filters and arms the debounce timer: the window enumeration itself happens once, in the dock's `listApps`.
unsafe extern "system" fn windows_hook(
    _hook: HWINEVENTHOOK,
    _event: u32,
    hwnd: HWND,
    id_object: i32,
    id_child: i32,
    _thread: u32,
    _time: u32,
) {
    // OBJID_WINDOW / CHILDID_SELF: the window itself, not its caret, cursor, scroll bars or a child element.
    if id_object != 0 || id_child != 0 || hwnd.is_invalid() || !is_app_window_candidate(hwnd) {
        return;
    }
    if WINDOWS_CHANGED_PENDING.swap(true, Ordering::SeqCst) {
        return;
    }
    let sentinel = HWND_SENTINEL.load(Ordering::SeqCst);
    if sentinel == 0 || unsafe { SetTimer(Some(HWND(sentinel as *mut core::ffi::c_void)), TIMER_WINDOWS_CHANGED, WINDOWS_CHANGED_DEBOUNCE_MS, None) } == 0 {
        // No timer: let the next event try again (the dock's slow safety poll still catches up).
        WINDOWS_CHANGED_PENDING.store(false, Ordering::SeqCst);
    }
}

/// Could this window be a taskbar button? Top-level, and not a tool window (tooltips, menus, popups) unless it
/// asks for a button (WS_EX_APPWINDOW). Cheap: hovering anywhere shows and hides tooltips all the time.
fn is_app_window_candidate(hwnd: HWND) -> bool {
    const WS_EX_TOOLWINDOW_BITS: u32 = 0x0000_0080;
    const WS_EX_APPWINDOW_BITS: u32 = 0x0004_0000;
    unsafe {
        if GetAncestor(hwnd, GA_ROOT) != hwnd {
            return false;
        }
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        ex & WS_EX_TOOLWINDOW_BITS == 0 || ex & WS_EX_APPWINDOW_BITS != 0
    }
}

/// End the sentinel's message loop (app exit). Restoration never depends on it: every exit path
/// restores the taskbar itself.
pub fn stop() {
    let tid = THREAD_ID.swap(0, Ordering::SeqCst);
    if tid != 0 {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    }
}

/// Spawn the sentinel thread. If the hotkey is already owned by another program the failure is
/// logged and the rest of the sentinel (session-end + Explorer restart handling) still runs.
pub fn start(callback: Callback) {
    let _ = CALLBACK.set(callback);
    std::thread::Builder::new()
        .name("lucent-sentinel".into())
        .spawn(|| unsafe {
            let instance = GetModuleHandleW(None).unwrap_or_default();
            let class_name = w!("LucentSentinelWindow");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wnd_proc),
                hInstance: instance.into(),
                lpszClassName: class_name,
                ..Default::default()
            };
            RegisterClassW(&wc);
            TASKBAR_CREATED_MSG.store(RegisterWindowMessageW(w!("TaskbarCreated")), Ordering::SeqCst);

            // A real top-level window: HWND_MESSAGE windows do not receive WM_QUERYENDSESSION or
            // broadcast messages such as TaskbarCreated. It is *visible* (1x1, fully transparent,
            // off-screen, click-through, never activated) so a graceful `taskkill` still has a
            // window to send WM_CLOSE to while the dock and toast are hidden behind a fullscreen app.
            let hwnd = match CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE,
                class_name,
                w!("lucent sentinel"),
                WS_POPUP,
                -32000,
                -32000,
                1,
                1,
                None,
                None,
                Some(instance.into()),
                None,
            ) {
                Ok(h) => h,
                Err(err) => {
                    eprintln!("[lucent] sentinel window creation failed: {err}");
                    return;
                }
            };

            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 0, LWA_ALPHA);
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);

            if let Err(err) = RegisterHotKey(
                Some(hwnd),
                HOTKEY_RESTORE_ID,
                MOD_CONTROL | MOD_ALT | MOD_SHIFT | MOD_NOREPEAT,
                u32::from(b'R'),
            ) {
                eprintln!("[lucent] could not register Ctrl+Alt+Shift+R: {err}");
            }
            // Bug report: snapshot taken on the press, before anything opens (a glitch is still on screen).
            if let Err(err) = RegisterHotKey(Some(hwnd), HOTKEY_REPORT_ID, MOD_CONTROL | MOD_ALT | MOD_SHIFT | MOD_NOREPEAT, u32::from(b'B')) {
                eprintln!("[lucent] could not register Ctrl+Alt+Shift+B: {err}");
            }

            // Out of context: Windows posts the event to this thread's queue, nothing is loaded
            // into other processes.
            let hook = SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_FOREGROUND,
                None,
                Some(foreground_hook),
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            );
            // Running apps: four ranges, so the frequent events in between (location / reorder / value changes)
            // are never posted to this thread.
            let window_hooks: Vec<HWINEVENTHOOK> = [
                (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
                (EVENT_OBJECT_SHOW, EVENT_OBJECT_HIDE),
                (EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_NAMECHANGE),
                (EVENT_OBJECT_CLOAKED, EVENT_OBJECT_UNCLOAKED),
            ]
            .into_iter()
            .map(|(min, max)| SetWinEventHook(min, max, None, Some(windows_hook), 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS))
            .filter(|h| !h.is_invalid())
            .collect();
            THREAD_ID.store(GetCurrentThreadId(), Ordering::SeqCst);
            HWND_SENTINEL.store(hwnd.0 as isize, Ordering::SeqCst);
            // Whatever was asked before this thread ran: Alt+Space and the reserved bands.
            apply_search_hotkey(hwnd, SEARCH_WANTED.load(Ordering::SeqCst));
            super::appbar::sync();
            // Laptop panel brightness pushed by Windows (Fn keys): no polling. Desktops never send it.
            let brightness_note = RegisterPowerSettingNotification(HANDLE(hwnd.0), &brightness::VIDEO_CURRENT_BRIGHTNESS, DEVICE_NOTIFY_WINDOW_HANDLE).ok();

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            // `stop` (app exit): the hook, the hotkey and the window are released on this thread.
            if let Some(note) = brightness_note {
                let _ = UnregisterPowerSettingNotification(note);
            }
            if !hook.is_invalid() {
                let _ = UnhookWinEvent(hook);
            }
            for h in window_hooks {
                let _ = UnhookWinEvent(h);
            }
            let _ = KillTimer(Some(hwnd), TIMER_WINDOWS_CHANGED);
            HWND_SENTINEL.store(0, Ordering::SeqCst);
            let _ = UnregisterHotKey(Some(hwnd), HOTKEY_RESTORE_ID);
            let _ = UnregisterHotKey(Some(hwnd), HOTKEY_SEARCH_ID);
            let _ = UnregisterHotKey(Some(hwnd), HOTKEY_REPORT_ID);
            let _ = DestroyWindow(hwnd);
        })
        .expect("spawn sentinel thread");
}
