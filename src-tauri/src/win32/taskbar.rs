//! Non-destructive Windows taskbar replacement.
//!
//! Safety invariants (see CLAUDE.md):
//! * The original AppBar state is captured once, before any modification, and mirrored to
//!   `%APPDATA%\lucent\taskbar_state.json` so a hard-killed session can be repaired on next launch.
//! * `restore()` is idempotent, lock-free on the hot path and safe to call from panic hooks,
//!   console handlers and session-end messages.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject, GDI_REGION_TYPE, GetWindowRgnBox, NULLREGION, SetWindowRgn};
use windows::Win32::UI::Shell::{
    ABM_GETSTATE, ABM_SETSTATE, ABS_ALWAYSONTOP, ABS_AUTOHIDE, APPBARDATA, SHAppBarMessage,
};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, FindWindowW, GetPropW, IsWindowVisible, RemovePropW, SW_HIDE, SW_SHOWNA, SetPropW, ShowWindow,
};
use windows::core::w;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskbarMode {
    /// Leave the Windows taskbar untouched.
    Native,
    /// Force ABS_AUTOHIDE so the native taskbar collapses off-screen.
    AutoHide,
    /// Reclaim the work area and prevent Windows from drawing the tray if it wakes up.
    CompletelyHidden,
}

impl TaskbarMode {
    pub fn parse(value: &str) -> TaskbarMode {
        match value {
            "native" => TaskbarMode::Native,
            "completely_hidden" => TaskbarMode::CompletelyHidden,
            _ => TaskbarMode::AutoHide,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum TaskbarDisplay {
    Native,
    AutoHide,
    CompletelyHidden,
    VisibleFromAutoHide,
    VisibleFromHidden,
}

impl From<TaskbarMode> for TaskbarDisplay {
    fn from(mode: TaskbarMode) -> Self {
        match mode {
            TaskbarMode::Native => Self::Native,
            TaskbarMode::AutoHide => Self::AutoHide,
            TaskbarMode::CompletelyHidden => Self::CompletelyHidden,
        }
    }
}

impl TaskbarDisplay {
    fn current() -> Self {
        match CURRENT_MODE.load(Ordering::SeqCst) {
            code if code == Self::AutoHide as u8 => Self::AutoHide,
            code if code == Self::CompletelyHidden as u8 => Self::CompletelyHidden,
            code if code == Self::VisibleFromAutoHide as u8 => Self::VisibleFromAutoHide,
            code if code == Self::VisibleFromHidden as u8 => Self::VisibleFromHidden,
            _ => Self::Native,
        }
    }

    fn after_shortcut(self) -> Self {
        match self {
            Self::Native => Self::Native,
            Self::AutoHide => Self::VisibleFromAutoHide,
            Self::CompletelyHidden => Self::VisibleFromHidden,
            Self::VisibleFromAutoHide => Self::AutoHide,
            Self::VisibleFromHidden => Self::CompletelyHidden,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct PersistedState {
    original_state: u32,
}

/// `u32::MAX` means "not captured yet".
static ORIGINAL_STATE: AtomicU32 = AtomicU32::new(u32::MAX);
static MODIFIED: AtomicBool = AtomicBool::new(false);
// The actual display mode, including temporary overrides made by the shortcut.
static CURRENT_MODE: AtomicU8 = AtomicU8::new(TaskbarDisplay::Native as u8);
/// Latched by `restore_for_exit`: once lucent is quitting nothing may hide the taskbar again
/// (the state file is already gone, so a later hard kill could not repair it).
static QUITTING: AtomicBool = AtomicBool::new(false);

fn state_file() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|appdata| PathBuf::from(appdata).join("lucent").join("taskbar_state.json"))
}

fn persist_original(state: u32) {
    if let Some(path) = state_file() {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string(&PersistedState { original_state: state }) {
            let _ = std::fs::write(path, json);
        }
    }
}

fn clear_persisted() {
    if let Some(path) = state_file() {
        let _ = std::fs::remove_file(path);
    }
}

fn read_persisted() -> Option<u32> {
    let path = state_file()?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<PersistedState>(&text).ok().map(|p| p.original_state)
}

/// Primary `Shell_TrayWnd` followed by every `Shell_SecondaryTrayWnd`.
pub fn find_taskbars() -> Vec<HWND> {
    let mut out = Vec::new();
    unsafe {
        if let Ok(primary) = FindWindowW(w!("Shell_TrayWnd"), None) {
            if !primary.is_invalid() {
                out.push(primary);
            }
        }
        let mut after: Option<HWND> = None;
        // Bounded loop: no machine has more than a few dozen monitors.
        for _ in 0..64 {
            match FindWindowExW(None, after, w!("Shell_SecondaryTrayWnd"), None) {
                Ok(hwnd) if !hwnd.is_invalid() => {
                    out.push(hwnd);
                    after = Some(hwnd);
                }
                _ => break,
            }
        }
    }
    out
}

fn appbar_data() -> APPBARDATA {
    let primary = unsafe { FindWindowW(w!("Shell_TrayWnd"), None) }.unwrap_or_default();
    APPBARDATA {
        cbSize: std::mem::size_of::<APPBARDATA>() as u32,
        hWnd: primary,
        uCallbackMessage: 0,
        uEdge: 0,
        rc: RECT::default(),
        lParam: LPARAM(0),
    }
}

pub fn get_state() -> u32 {
    let mut abd = appbar_data();
    unsafe { SHAppBarMessage(ABM_GETSTATE, &mut abd) as u32 }
}

fn set_state(state: u32) {
    let mut abd = appbar_data();
    abd.lParam = LPARAM(state as isize);
    unsafe {
        SHAppBarMessage(ABM_SETSTATE, &mut abd);
    }
}

/// Auto-hide on / off as asked, sent only when it really changes: each ABM_SETSTATE resizes the work area and
/// Explorer re-flows the desktop icons (« mes raccourcis se mélangent »). The icons are put back where they were,
/// on a short thread, or before returning when `wait` (quit, guardian: the process ends right after).
fn change_state(state: u32, wait: bool) {
    change_state_with_snapshot(state, wait, super::desktop_icons::snapshot, || true);
}

fn change_state_with_snapshot(
    state: u32,
    wait: bool,
    snapshot: impl FnOnce() -> Option<super::desktop_icons::Layout>,
    still_wanted: impl FnOnce() -> bool,
) {
    if get_state() & ABS_AUTOHIDE == state & ABS_AUTOHIDE {
        return;
    }
    let icons = snapshot();
    if !still_wanted() {
        return;
    }
    set_state(state);
    let Some(icons) = icons else { return };
    if wait {
        icons.settle(&[150, 450]);
    } else {
        let _ = std::thread::Builder::new().name("lucent-icons-settle".into()).spawn(move || icons.settle(&[250, 800, 2000]));
    }
}

// Explorer can stall an IFolderView request while its work area is changing. Only one
// snapshot may be in flight, and the taskbar remains usable even if Explorer stalls.
fn try_snapshot(
    snapshot: impl FnOnce() -> Option<super::desktop_icons::Layout> + Send + 'static,
    timeout: Duration,
) -> Option<super::desktop_icons::Layout> {
    static BUSY: AtomicBool = AtomicBool::new(false);
    if BUSY.swap(true, Ordering::SeqCst) {
        return None;
    }
    let (sender, result) = mpsc::sync_channel(1);
    if std::thread::Builder::new().name("lucent-taskbar-snapshot".into()).spawn(move || {
        let icons = snapshot();
        BUSY.store(false, Ordering::SeqCst);
        let _ = sender.send(icons);
    }).is_err() {
        BUSY.store(false, Ordering::SeqCst);
        return None;
    }
    result.recv_timeout(timeout).ok().flatten()
}

fn change_display_state(mode: TaskbarDisplay, state: u32) {
    change_state_with_snapshot(
        state,
        false,
        || try_snapshot(super::desktop_icons::snapshot, Duration::from_millis(400)),
        || !QUITTING.load(Ordering::SeqCst) && TaskbarDisplay::current() == mode,
    );
}

fn taskbar_region(hwnd: HWND) -> GDI_REGION_TYPE {
    let mut rect = RECT::default();
    unsafe { GetWindowRgnBox(hwnd, &mut rect) }
}

// The marker belongs to this HWND, so a restarted Explorer starts without it. The guardian
// can remove our region after a crash without having to share an in-process GDI handle.
const TASKBAR_CLIP_PROPERTY: windows::core::PCWSTR = w!("com.ayoubyone.lucent.taskbarClip");

fn clip_taskbar(hwnd: HWND) {
    unsafe {
        // Zero means there is no region to preserve. Leave custom regions alone.
        if taskbar_region(hwnd).0 != 0 {
            return;
        }
        let region = CreateRectRgn(0, 0, 0, 0);
        if region.is_invalid() {
            return;
        }
        let marked = SetPropW(hwnd, TASKBAR_CLIP_PROPERTY, Some(HANDLE(1_usize as *mut _))).is_ok();
        if !marked || SetWindowRgn(hwnd, Some(region), true) == 0 {
            let _ = DeleteObject(region.into());
            if marked {
                let _ = RemovePropW(hwnd, TASKBAR_CLIP_PROPERTY);
            }
        }
    }
}

fn restore_taskbar_clip(hwnd: HWND) {
    unsafe {
        if GetPropW(hwnd, TASKBAR_CLIP_PROPERTY).is_invalid() {
            return;
        }
        if taskbar_region(hwnd) != NULLREGION || SetWindowRgn(hwnd, None, true) != 0 {
            let _ = RemovePropW(hwnd, TASKBAR_CLIP_PROPERTY);
        }
    }
}

fn show_all() {
    for hwnd in find_taskbars() {
        restore_taskbar_clip(hwnd);
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNA);
        }
    }
}

fn hide_all() {
    // The on-disk recovery state must exist before applying a change that survives this process.
    let clip = state_file().is_some_and(|path| path.is_file());
    for hwnd in find_taskbars() {
        if clip {
            clip_taskbar(hwnd);
        }
        if QUITTING.load(Ordering::SeqCst) || TaskbarDisplay::current() != TaskbarDisplay::CompletelyHidden {
            restore_taskbar_clip(hwnd);
            return;
        }
        unsafe {
            if IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
    }
}

/// Used by the guardian process after lucent died: if the state file still exists, lucent never
/// restored, so put the taskbar back exactly as it was. Returns true when a repair happened.
pub fn repair_from_persisted() -> bool {
    match read_persisted() {
        Some(previous) => {
            show_all();
            change_state(previous, true);
            // Explorer already gone (shutdown): it never got the state, the next launch's `init` applies it.
            if shell_running() {
                clear_persisted();
            }
            true
        }
        None => false,
    }
}

/// Must run before any modification. If a previous session crashed without restoring,
/// repair the taskbar using the persisted original and keep that as the true original.
pub fn init() {
    if let Some(previous) = read_persisted() {
        show_all();
        change_state(previous, false);
        ORIGINAL_STATE.store(previous, Ordering::SeqCst);
    } else {
        let state = get_state();
        ORIGINAL_STATE.store(state & (ABS_AUTOHIDE | ABS_ALWAYSONTOP), Ordering::SeqCst);
    }
}

fn capture_original_once() -> u32 {
    let mut original = ORIGINAL_STATE.load(Ordering::SeqCst);
    if original == u32::MAX {
        original = get_state() & (ABS_AUTOHIDE | ABS_ALWAYSONTOP);
        ORIGINAL_STATE.store(original, Ordering::SeqCst);
    }
    original
}

/// A settings change takes precedence over a temporary display mode.
pub fn apply(mode: TaskbarMode) {
    apply_display(mode.into());
}

pub fn toggle_native_visibility() {
    apply_display(TaskbarDisplay::current().after_shortcut());
}

fn apply_display(mode: TaskbarDisplay) {
    if mode == TaskbarDisplay::Native {
        restore();
        return;
    }
    if QUITTING.load(Ordering::SeqCst) {
        return;
    }
    let original = capture_original_once();
    persist_original(original);
    MODIFIED.store(true, Ordering::SeqCst);
    CURRENT_MODE.store(mode as u8, Ordering::SeqCst);

    let mut state = original & ABS_ALWAYSONTOP;
    if matches!(mode, TaskbarDisplay::AutoHide | TaskbarDisplay::CompletelyHidden) {
        state |= ABS_AUTOHIDE;
    }
    if mode == TaskbarDisplay::CompletelyHidden {
        change_display_state(mode, state);
        hide_all();
    } else {
        show_all();
        change_display_state(mode, state);
    }
}

/// Keep the effective mode, including a temporary reveal, when Explorer restarts.
pub fn reapply() {
    let mode = TaskbarDisplay::current();
    if mode != TaskbarDisplay::Native {
        apply_display(mode);
    }
}

/// In `completely_hidden` mode Windows re-shows the tray when Start opens; hide it again.
pub fn enforce_hidden() {
    if QUITTING.load(Ordering::SeqCst) || TaskbarDisplay::current() != TaskbarDisplay::CompletelyHidden {
        return;
    }
    hide_all();
}

/// Restore for good: the process is exiting.
pub fn restore_for_exit() {
    QUITTING.store(true, Ordering::SeqCst);
    if MODIFIED.load(Ordering::SeqCst) {
        // A normal quit has time to keep the desktop icons in place; restore() below stays the plain, instant path.
        show_all();
        let original = ORIGINAL_STATE.load(Ordering::SeqCst);
        if original != u32::MAX {
            change_state(original, true);
        }
    }
    restore();
}

/// Lucent is exiting: nothing may hide the taskbar or reserve screen space again.
pub fn quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

/// The exit was called off (an update whose installer never started): `apply` works again.
pub fn cancel_quit() {
    QUITTING.store(false, Ordering::SeqCst);
}

/// Unconditional, idempotent restoration of the native taskbar (and of the full work area: « Réserver l'espace »).
pub fn restore() {
    CURRENT_MODE.store(TaskbarDisplay::Native as u8, Ordering::SeqCst);
    super::appbar::release_all();
    show_all();
    let mut applied = true;
    if MODIFIED.swap(false, Ordering::SeqCst) {
        let original = ORIGINAL_STATE.load(Ordering::SeqCst);
        // Only when it differs: a needless ABM_SETSTATE still makes Explorer re-flow the desktop icons.
        if original != u32::MAX && get_state() & ABS_AUTOHIDE != original & ABS_AUTOHIDE {
            set_state(original);
        }
        // No shell to take it (Explorer already closed at shutdown, or crashed): it keeps auto-hide on and the next
        // launch would read "on" as the user's own setting, so Windows' « Automatically hide the taskbar » came back
        // on after every restart (#19). The file stays and the next launch's `init` restores the real original.
        applied = shell_running();
    }
    if applied {
        clear_persisted();
    }
}

/// Explorer's taskbar exists: an ABM_SETSTATE sent now reaches the shell.
fn shell_running() -> bool {
    !find_taskbars().is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::win32::desktop_icons::{Layout, snapshot};

    #[test]
    fn shortcut_restores_the_mode_it_temporarily_replaced() {
        use TaskbarDisplay::*;
        for (preferred, shown) in [(AutoHide, VisibleFromAutoHide), (CompletelyHidden, VisibleFromHidden)] {
            assert_eq!(preferred.after_shortcut(), shown);
            assert_eq!(shown.after_shortcut(), preferred);
        }
        assert_eq!(Native.after_shortcut(), Native);
    }

    #[test]
    fn a_stalled_snapshot_does_not_hold_up_a_taskbar_change() {
        let (release, blocked) = mpsc::channel();
        let result = try_snapshot(move || {
            let _ = blocked.recv();
            None
        }, Duration::from_millis(20));
        let _ = release.send(());
        assert!(result.is_none());
    }

    #[test]
    fn hidden_taskbar_region_can_be_restored_without_removing_an_existing_clip() {
        use windows::Win32::Graphics::Gdi::{CreateRectRgn, NULLREGION, SIMPLEREGION, SetWindowRgn};
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW,
        };

        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(), w!("STATIC"), w!("Taskbar region test"), WS_OVERLAPPEDWINDOW,
                0, 0, 300, 200, None, None, None, None,
            ).expect("create a test window")
        };
        let original = taskbar_region(hwnd);
        clip_taskbar(hwnd);
        let clipped = taskbar_region(hwnd);
        clip_taskbar(hwnd);
        restore_taskbar_clip(hwnd);
        let restored = taskbar_region(hwnd);

        let custom = unsafe { CreateRectRgn(0, 0, 40, 50) };
        assert_ne!(unsafe { SetWindowRgn(hwnd, Some(custom), false) }, 0);
        clip_taskbar(hwnd);
        restore_taskbar_clip(hwnd);
        let preserved = taskbar_region(hwnd);
        unsafe { DestroyWindow(hwnd).expect("destroy test window") };

        assert_eq!(clipped, NULLREGION);
        assert_eq!(restored, original);
        assert_eq!(preserved, SIMPLEREGION);
    }

    /// Each icon as its (column, row) cell: with « Align to grid » Explorer re-spaces the rows to the new height
    /// (149 -> 155 px seen here), so pixels change while the arrangement does not.
    fn cells(l: &Layout) -> Vec<(usize, usize)> {
        let p = l.positions();
        let rank = |v: Vec<i32>| {
            let mut u = v.clone();
            u.sort();
            u.dedup();
            v.iter().map(|x| u.binary_search(x).unwrap()).collect::<Vec<_>>()
        };
        let (xs, ys) = (rank(p.iter().map(|q| q.0).collect()), rank(p.iter().map(|q| q.1).collect()));
        xs.into_iter().zip(ys).collect()
    }

    /// Live: flips auto-hide off and back on this PC (the taskbar shows for a moment): every desktop icon keeps its
    /// cell after each flip, and a displaced icon is put back. State and icons are restored at the end.
    #[test]
    #[ignore]
    fn live_desktop_icons_survive_an_auto_hide_flip() {
        let original = get_state();
        let before = snapshot().expect("desktop icons readable");
        let wait = || std::thread::sleep(std::time::Duration::from_millis(1500));
        change_state(original ^ ABS_AUTOHIDE, true);
        wait();
        let flipped = snapshot().map(|l| cells(&l)).unwrap_or_default();
        change_state(original, true);
        wait();
        let back = snapshot().expect("readable");
        set_state(original);
        before.reapply();
        let restored = snapshot().expect("readable");
        assert_eq!(flipped, cells(&before), "icons changed cells after the first flip");
        assert_eq!(cells(&back), cells(&before), "icons changed cells after flipping back");
        assert_eq!(restored.positions(), before.positions(), "reapply puts every icon back exactly");
        println!("{} icons kept their cells through both flips", before.positions().len());
    }
}
