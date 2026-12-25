//! Desktop-only commands for the opt-in built-in browser (Tauri 2 child webviews).

use crate::browser::{BrowserBounds, BrowserPageContent, BrowserPageInfo};
use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::IdeResult;
use tauri::{AppHandle, State, Window};

/// Opens (or navigates) a built-in browser child webview for `tab_id`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_open(
    window: Window,
    state: State<'_, AppState>,
    tab_id: String,
    url: String,
    bounds: BrowserBounds,
    visible: bool,
) -> IdeResult<BrowserPageInfo> {
    state.browser.open(&window, &state.sink, &tab_id, &url, bounds, visible)
}

/// Navigates an open browser tab to `url`.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_navigate(
    window: Window,
    state: State<'_, AppState>,
    tab_id: String,
    url: String,
) -> IdeResult<()> {
    state.browser.navigate(&window, &tab_id, &url)
}

/// Navigates backward in the tab's native history.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_go_back(window: Window, state: State<'_, AppState>, tab_id: String) -> IdeResult<()> {
    state.browser.go_back(&window, &tab_id)
}

/// Navigates forward in the tab's native history.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_go_forward(window: Window, state: State<'_, AppState>, tab_id: String) -> IdeResult<()> {
    state.browser.go_forward(&window, &tab_id)
}

/// Reloads the tab's current document.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_reload(window: Window, state: State<'_, AppState>, tab_id: String) -> IdeResult<()> {
    state.browser.reload(&window, &tab_id)
}

/// Updates the child webview's logical bounds within the host window.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_set_bounds(
    window: Window,
    state: State<'_, AppState>,
    tab_id: String,
    bounds: BrowserBounds,
) -> IdeResult<()> {
    state.browser.set_bounds(&window, &tab_id, bounds)
}

/// Shows or hides the child webview without destroying its page state.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_set_visible(
    window: Window,
    state: State<'_, AppState>,
    tab_id: String,
    visible: bool,
) -> IdeResult<()> {
    state.browser.set_visible(&window, &tab_id, visible)
}

/// Destroys a single browser tab's child webview.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_close(window: Window, state: State<'_, AppState>, tab_id: String) -> IdeResult<()> {
    state.browser.close(&window, &tab_id)
}

/// Destroys every browser child webview belonging to the calling window.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_close_all(app: AppHandle, window: Window, state: State<'_, AppState>) -> IdeResult<()> {
    state.browser.close_window(&app, window.label());
    Ok(())
}

/// Returns observable metadata (URL, title, loading) for an open browser tab.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_page_info(
    window: Window,
    state: State<'_, AppState>,
    tab_id: String,
) -> IdeResult<BrowserPageInfo> {
    state.browser.page_info(&window, &tab_id)
}

/// Extracts text, selection, and metadata from an open browser tab on demand.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_extract_page(
    window: Window,
    state: State<'_, AppState>,
    tab_id: String,
) -> IdeResult<BrowserPageContent> {
    state.browser.extract_page(&window, &tab_id).await
}

/// Captures a viewport JPEG data URL used as a backdrop while an IDE overlay covers the browser.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn browser_snapshot(window: Window, state: State<'_, AppState>, tab_id: String) -> IdeResult<Option<String>> {
    state.browser.snapshot(&window, &tab_id).await
}

ide_command::desktop_domain!(
    browser_close,
    browser_close_all,
    browser_extract_page,
    browser_go_back,
    browser_go_forward,
    browser_navigate,
    browser_open,
    browser_page_info,
    browser_reload,
    browser_set_bounds,
    browser_set_visible,
    browser_snapshot
);
