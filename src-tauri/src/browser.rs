//! Native built-in browser manager backed by frameless Tauri 2 `WebviewWindow`s.
//!
//! Each browser tab owns an isolated, borderless `WebviewWindow` loaded with
//! `WebviewUrl::External` (never exposing `window.__TAURI__`) and positioned
//! over its host window's viewport rect. Using a separate `WebviewWindow`
//! preserves the host window's single-webview invariant (`get_webview_window`).
//! Nothing is created until the user explicitly enables and opens the browser.

use ide_core::{IdeError, IdeEvent, IdeResult, SharedSink};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{LogicalPosition, LogicalSize, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window};

/// Maximum accepted address length (matches deepseek-harness `MAX_BROWSER_URL_LENGTH`).
pub const MAX_BROWSER_URL_LENGTH: usize = 16 * 1024;

/// Page-side automation, console, and network capture bridge injected into every built-in browser tab.
const BRIDGE_SCRIPT: &str = include_str!("browser_bridge.js");

/// Logical pixel rectangle of the browser viewport inside its host window.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Snapshot of a browser tab's observable metadata.
#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPageInfo {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
}

/// Extracted page content returned on explicit demand.
#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPageContent {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub text: String,
    pub selection: String,
    pub html_length: u32,
}

/// Captured viewport screenshot returned to AI agents or diagnostics.
#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserScreenshot {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub mime_type: String,
    pub data_base64: String,
}

struct BrowserEntry {
    window_label: String,
    webview_label: String,
    url: String,
    title: String,
    loading: bool,
    bounds: BrowserBounds,
    visible: bool,
}

/// Tracks active built-in browser windows across host windows.
#[derive(Default)]
pub struct BrowserManager {
    entries: Mutex<HashMap<String, BrowserEntry>>,
    /// Maps each browser window's native handle (`NSWindow *` on macOS) to its owning host window label.
    #[cfg(target_os = "macos")]
    native_hosts: Mutex<HashMap<usize, String>>,
}

/// Validates and normalizes an HTTP(S) URL for the built-in browser.
///
/// Rejects non-HTTP(S) schemes (`file:`, `javascript:`, `data:`, `blob:`, `tauri:`,
/// `openidea-plugin:`), embedded credentials (`user:pass@host`), overlong inputs,
/// and the IDE's own webview origin.
pub fn validate_browser_url(raw: &str, app_origin: Option<&str>) -> IdeResult<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(IdeError::invalid("URL cannot be empty"));
    }
    if trimmed.len() > MAX_BROWSER_URL_LENGTH {
        return Err(IdeError::invalid("URL is too long"));
    }
    let url = Url::parse(trimmed).map_err(|e| IdeError::invalid(format!("Invalid URL: {e}")))?;
    match url.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(IdeError::invalid(format!(
                "Unsupported protocol '{scheme}:'; only http: and https: are allowed"
            )));
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(IdeError::invalid("URLs with embedded credentials are not allowed"));
    }
    if let Some(origin) = app_origin {
        if let Ok(app_url) = Url::parse(origin) {
            if url.origin() == app_url.origin() {
                return Err(IdeError::invalid("Cannot open the IDE's own origin inside the built-in browser"));
            }
        }
    }
    Ok(url)
}

fn webview_label_for(window_label: &str, tab_id: &str) -> String {
    let safe_tab: String =
        tab_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    format!("browser-{window_label}-{safe_tab}")
}

fn key_for(window_label: &str, tab_id: &str) -> String {
    format!("{window_label}::{tab_id}")
}

fn screen_rect_for(host: &Window, bounds: BrowserBounds) -> (LogicalPosition<f64>, LogicalSize<f64>) {
    let scale = host.scale_factor().unwrap_or(1.0).max(0.5);
    let origin = host.inner_position().map(|p| (f64::from(p.x) / scale, f64::from(p.y) / scale)).unwrap_or((0.0, 0.0));
    let x = origin.0 + if bounds.x.is_finite() { bounds.x.max(0.0) } else { 0.0 };
    let y = origin.1 + if bounds.y.is_finite() { bounds.y.max(0.0) } else { 0.0 };
    let width = if bounds.width.is_finite() { bounds.width.max(1.0) } else { 1.0 };
    let height = if bounds.height.is_finite() { bounds.height.max(1.0) } else { 1.0 };
    (LogicalPosition::new(x, y), LogicalSize::new(width, height))
}

fn apply_rect(wv: &WebviewWindow, host: &Window, bounds: BrowserBounds) {
    let (pos, size) = screen_rect_for(host, bounds);
    let _ = wv.set_position(pos);
    let _ = wv.set_size(size);
}

/// Attaches `child` to `host` with `NSWindowAbove` so clicking or focusing the main IDE window
/// never orders the main window over the built-in browser viewport.
///
/// On macOS AppKit, `orderOut:` (called by `wv.hide()` or initial `.visible(false)`) detaches a
/// child window from its parent's `childWindows` list; calling `addChildWindow:ordered:` every
/// time the browser becomes visible or the host gains focus restores the parent-child z-order.
#[cfg(target_os = "macos")]
fn attach_child_above(host: &Window, child: &WebviewWindow) {
    use objc2_app_kit::{NSWindow, NSWindowOrderingMode};

    let host = host.clone();
    let child_handle = child.clone();
    let _ = child.run_on_main_thread(move || {
        let Ok(host_ptr) = host.ns_window() else { return };
        let Ok(child_ptr) = child_handle.ns_window() else { return };
        if host_ptr.is_null() || child_ptr.is_null() {
            return;
        }
        let host_ns = unsafe { &*(host_ptr as *const NSWindow) };
        let child_ns = unsafe { &*(child_ptr as *const NSWindow) };
        if host_ns.isVisible() {
            unsafe {
                host_ns.addChildWindow_ordered(child_ns, NSWindowOrderingMode::Above);
            }
        } else {
            host_ns.removeChildWindow(child_ns);
            child_ns.orderOut(None);
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn attach_child_above(_host: &Window, _child: &WebviewWindow) {}

/// Detaches `child` from `host` before hiding or closing it.
#[cfg(target_os = "macos")]
fn detach_child(host: &Window, child: &WebviewWindow) {
    use objc2_app_kit::NSWindow;

    let host = host.clone();
    let child_handle = child.clone();
    let _ = child.run_on_main_thread(move || {
        let Ok(host_ptr) = host.ns_window() else { return };
        let Ok(child_ptr) = child_handle.ns_window() else { return };
        if host_ptr.is_null() || child_ptr.is_null() {
            return;
        }
        let host_ns = unsafe { &*(host_ptr as *const NSWindow) };
        let child_ns = unsafe { &*(child_ptr as *const NSWindow) };
        host_ns.removeChildWindow(child_ns);
    });
}

#[cfg(not(target_os = "macos"))]
fn detach_child(_host: &Window, _child: &WebviewWindow) {}

impl BrowserManager {
    /// Creates or navigates a frameless browser `WebviewWindow` for `(window, tab_id)` at `bounds`.
    pub fn open(
        &self,
        window: &Window,
        sink: &SharedSink,
        tab_id: &str,
        raw_url: &str,
        bounds: BrowserBounds,
        visible: bool,
    ) -> IdeResult<BrowserPageInfo> {
        let app = window.app_handle();
        let app_origin = app.get_webview_window(window.label()).and_then(|w| w.url().ok()).map(|u| u.to_string());
        let parsed = validate_browser_url(raw_url, app_origin.as_deref())?;
        let window_label = window.label().to_owned();
        let entry_key = key_for(&window_label, tab_id);
        let wv_label = webview_label_for(&window_label, tab_id);

        if let Some(wv) = app.get_webview_window(&wv_label) {
            apply_rect(&wv, window, bounds);
            if visible {
                let _ = wv.show();
                attach_child_above(window, &wv);
            } else {
                detach_child(window, &wv);
                let _ = wv.hide();
            }
            wv.navigate(parsed.clone()).map_err(|e| IdeError::internal(format!("navigate failed: {e}")))?;
            let mut entries = self.entries.lock();
            let entry = entries.entry(entry_key).or_insert_with(|| BrowserEntry {
                window_label: window_label.clone(),
                webview_label: wv_label.clone(),
                url: parsed.to_string(),
                title: parsed.host_str().unwrap_or(parsed.as_str()).to_owned(),
                loading: true,
                bounds,
                visible,
            });
            entry.url = parsed.to_string();
            entry.loading = true;
            entry.bounds = bounds;
            entry.visible = visible;
            return Ok(BrowserPageInfo {
                tab_id: tab_id.to_owned(),
                url: entry.url.clone(),
                title: entry.title.clone(),
                loading: entry.loading,
            });
        }

        let initial_url = parsed.to_string();
        let initial_title = parsed.host_str().unwrap_or(&initial_url).to_owned();

        let nav_app_origin = app_origin.clone();
        let load_sink = sink.clone();
        let load_window = window_label.clone();
        let load_tab = tab_id.to_owned();
        let title_sink = sink.clone();
        let title_window = window_label.clone();
        let title_tab = tab_id.to_owned();
        let popup_sink = sink.clone();
        let popup_window = window_label.clone();
        let popup_app_origin = app_origin.clone();

        let (pos, size) = screen_rect_for(window, bounds);
        let mut builder = WebviewWindowBuilder::new(app, &wv_label, WebviewUrl::External(parsed))
            .initialization_script(BRIDGE_SCRIPT)
            .decorations(false)
            .shadow(false)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(false)
            .position(pos.x, pos.y)
            .inner_size(size.width, size.height)
            .on_navigation(move |url| validate_browser_url(url.as_str(), nav_app_origin.as_deref()).is_ok())
            .on_page_load(move |wv, payload| {
                let loading = matches!(payload.event(), PageLoadEvent::Started);
                let url = payload.url().to_string();
                let fallback_title = url.clone();
                if let Some(state) = wv.try_state::<crate::state::AppState>() {
                    let key = key_for(&load_window, &load_tab);
                    let mut entries = state.browser.entries.lock();
                    if let Some(entry) = entries.get_mut(&key) {
                        entry.url = url.clone();
                        entry.loading = loading;
                        let current_title = if entry.title.is_empty() { fallback_title } else { entry.title.clone() };
                        load_sink.emit(IdeEvent::BrowserState {
                            window: load_window.clone(),
                            tab_id: load_tab.clone(),
                            url,
                            title: current_title,
                            loading,
                        });
                        return;
                    }
                }
                load_sink.emit(IdeEvent::BrowserState {
                    window: load_window.clone(),
                    tab_id: load_tab.clone(),
                    url,
                    title: fallback_title,
                    loading,
                });
            })
            .on_document_title_changed(move |wv, title| {
                let url = wv.url().map(|u| u.to_string()).unwrap_or_default();
                let mut loading = false;
                if let Some(state) = wv.try_state::<crate::state::AppState>() {
                    let key = key_for(&title_window, &title_tab);
                    let mut entries = state.browser.entries.lock();
                    if let Some(entry) = entries.get_mut(&key) {
                        if !url.is_empty() {
                            entry.url = url.clone();
                        }
                        entry.title = title.clone();
                        loading = entry.loading;
                    }
                }
                title_sink.emit(IdeEvent::BrowserState {
                    window: title_window.clone(),
                    tab_id: title_tab.clone(),
                    url,
                    title,
                    loading,
                });
            })
            .on_new_window(move |url, _features| {
                if let Ok(valid) = validate_browser_url(url.as_str(), popup_app_origin.as_deref()) {
                    popup_sink.emit(IdeEvent::BrowserOpenTab { window: popup_window.clone(), url: valid.to_string() });
                }
                NewWindowResponse::Deny
            });

        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(parent_wv) = app.get_webview_window(window.label()) {
            builder = builder
                .parent(&parent_wv)
                .map_err(|e| IdeError::internal(format!("Failed to attach browser parent window: {e}")))?;
        }

        let child =
            builder.build().map_err(|e| IdeError::internal(format!("Failed to create browser webview: {e}")))?;

        #[cfg(target_os = "macos")]
        {
            if let Ok(ns_win) = child.ns_window() {
                self.native_hosts.lock().insert(ns_win as usize, window_label.clone());
            }
            install_macos_shortcut_monitor(app.clone(), sink.clone());
        }

        apply_rect(&child, window, bounds);
        if visible {
            let _ = child.show();
            attach_child_above(window, &child);
        }

        let info = BrowserPageInfo {
            tab_id: tab_id.to_owned(),
            url: initial_url.clone(),
            title: initial_title.clone(),
            loading: true,
        };
        self.entries.lock().insert(
            entry_key,
            BrowserEntry {
                window_label,
                webview_label: wv_label,
                url: initial_url,
                title: initial_title,
                loading: true,
                bounds,
                visible,
            },
        );
        Ok(info)
    }

    fn get_webview(&self, window: &Window, tab_id: &str) -> IdeResult<WebviewWindow> {
        let key = key_for(window.label(), tab_id);
        let wv_label = self
            .entries
            .lock()
            .get(&key)
            .map(|e| e.webview_label.clone())
            .ok_or_else(|| IdeError::not_found(format!("Browser tab '{tab_id}' is not open")))?;
        window
            .app_handle()
            .get_webview_window(&wv_label)
            .ok_or_else(|| IdeError::not_found(format!("Browser webview '{wv_label}' is no longer attached")))
    }

    /// Navigates an existing browser tab to a validated HTTP(S) URL.
    pub fn navigate(&self, window: &Window, tab_id: &str, raw_url: &str) -> IdeResult<()> {
        let app_origin =
            window.app_handle().get_webview_window(window.label()).and_then(|w| w.url().ok()).map(|u| u.to_string());
        let parsed = validate_browser_url(raw_url, app_origin.as_deref())?;
        let wv = self.get_webview(window, tab_id)?;
        wv.navigate(parsed.clone()).map_err(|e| IdeError::internal(format!("navigate failed: {e}")))?;
        let key = key_for(window.label(), tab_id);
        if let Some(entry) = self.entries.lock().get_mut(&key) {
            entry.url = parsed.to_string();
            entry.loading = true;
        }
        Ok(())
    }

    pub fn go_back(&self, window: &Window, tab_id: &str) -> IdeResult<()> {
        let wv = self.get_webview(window, tab_id)?;
        wv.eval("window.history.back()").map_err(|e| IdeError::internal(format!("go_back failed: {e}")))
    }

    pub fn go_forward(&self, window: &Window, tab_id: &str) -> IdeResult<()> {
        let wv = self.get_webview(window, tab_id)?;
        wv.eval("window.history.forward()").map_err(|e| IdeError::internal(format!("go_forward failed: {e}")))
    }

    pub fn reload(&self, window: &Window, tab_id: &str) -> IdeResult<()> {
        let wv = self.get_webview(window, tab_id)?;
        wv.eval("window.location.reload()").map_err(|e| IdeError::internal(format!("reload failed: {e}")))
    }

    pub fn set_bounds(&self, window: &Window, tab_id: &str, bounds: BrowserBounds) -> IdeResult<()> {
        let wv = self.get_webview(window, tab_id)?;
        let key = key_for(window.label(), tab_id);
        if let Some(entry) = self.entries.lock().get_mut(&key) {
            entry.bounds = bounds;
        }
        apply_rect(&wv, window, bounds);
        Ok(())
    }

    pub fn set_visible(&self, window: &Window, tab_id: &str, visible: bool) -> IdeResult<()> {
        let wv = self.get_webview(window, tab_id)?;
        let key = key_for(window.label(), tab_id);
        let bounds = {
            let mut entries = self.entries.lock();
            entries.get_mut(&key).map(|e| {
                e.visible = visible;
                e.bounds
            })
        };
        if visible {
            if let Some(b) = bounds {
                apply_rect(&wv, window, b);
            }
            wv.show().map_err(|e| IdeError::internal(format!("show failed: {e}")))?;
            attach_child_above(window, &wv);
            Ok(())
        } else {
            detach_child(window, &wv);
            wv.hide().map_err(|e| IdeError::internal(format!("hide failed: {e}")))
        }
    }

    /// Re-positions every browser window docked to `host` after the host moves or resizes.
    pub fn sync_host_position(&self, host: &Window) {
        let items: Vec<(String, BrowserBounds)> = self
            .entries
            .lock()
            .values()
            .filter(|e| e.window_label == host.label() && e.visible)
            .map(|e| (e.webview_label.clone(), e.bounds))
            .collect();
        let app = host.app_handle();
        for (label, bounds) in items {
            if let Some(wv) = app.get_webview_window(&label) {
                apply_rect(&wv, host, bounds);
                attach_child_above(host, &wv);
            }
        }
    }

    /// Re-attaches every visible browser child window above `host` when `host` gains focus
    /// (prevents AppKit from ordering the main window over detached browser child windows).
    pub fn sync_host_focus(&self, host: &Window) {
        self.sync_host_position(host);
    }

    pub fn close(&self, window: &Window, tab_id: &str) -> IdeResult<()> {
        let key = key_for(window.label(), tab_id);
        let removed = self.entries.lock().remove(&key);
        if let Some(entry) = removed {
            if let Some(wv) = window.app_handle().get_webview_window(&entry.webview_label) {
                detach_child(window, &wv);
                #[cfg(target_os = "macos")]
                if let Ok(ns_win) = wv.ns_window() {
                    self.native_hosts.lock().remove(&(ns_win as usize));
                }
                let _ = wv.close();
            }
        }
        Ok(())
    }

    /// Closes every browser window belonging to `window_label`.
    pub fn close_window(&self, app: &tauri::AppHandle, window_label: &str) {
        let labels: Vec<String> = {
            let mut entries = self.entries.lock();
            let keys: Vec<String> =
                entries.iter().filter(|(_, v)| v.window_label == window_label).map(|(k, _)| k.clone()).collect();
            keys.into_iter().filter_map(|k| entries.remove(&k).map(|e| e.webview_label)).collect()
        };
        for label in labels {
            if let Some(wv) = app.get_webview_window(&label) {
                #[cfg(target_os = "macos")]
                if let Ok(ns_win) = wv.ns_window() {
                    self.native_hosts.lock().remove(&(ns_win as usize));
                }
                let _ = wv.close();
            }
        }
    }

    /// Returns observable metadata for an open browser tab.
    pub fn page_info(&self, window: &Window, tab_id: &str) -> IdeResult<BrowserPageInfo> {
        let key = key_for(window.label(), tab_id);
        let live_url = self.get_webview(window, tab_id).ok().and_then(|wv| wv.url().ok()).map(|u| u.to_string());
        let entries = self.entries.lock();
        let entry =
            entries.get(&key).ok_or_else(|| IdeError::not_found(format!("Browser tab '{tab_id}' is not open")))?;
        Ok(BrowserPageInfo {
            tab_id: tab_id.to_owned(),
            url: live_url.unwrap_or_else(|| entry.url.clone()),
            title: entry.title.clone(),
            loading: entry.loading,
        })
    }

    /// Extracts text, selection, and basic metrics from the active document on demand.
    pub async fn extract_page(&self, window: &Window, tab_id: &str) -> IdeResult<BrowserPageContent> {
        let info = self.page_info(window, tab_id)?;
        let wv = self.get_webview(window, tab_id)?;
        extract_page_from_webview(&wv, info).await
    }

    /// Captures a lightweight viewport snapshot data URL used as a seamless backdrop
    /// while the native browser window is temporarily hidden behind an IDE overlay.
    pub async fn snapshot(&self, window: &Window, tab_id: &str) -> IdeResult<Option<String>> {
        let wv = self.get_webview(window, tab_id)?;
        snapshot_webview(&wv).await
    }

    /// Captures a PNG viewport screenshot for AI agent visual verification.
    pub async fn capture_screenshot(&self, window: &Window, tab_id: &str) -> IdeResult<BrowserScreenshot> {
        let info = self.page_info(window, tab_id)?;
        let wv = self.get_webview(window, tab_id)?;
        let data_base64 = screenshot_webview_png(&wv).await?;
        Ok(BrowserScreenshot {
            tab_id: info.tab_id,
            url: info.url,
            title: info.title,
            mime_type: "image/png".into(),
            data_base64,
        })
    }

    /// Waits for an in-flight navigation on `tab_id` to finish loading (or until `timeout_ms`).
    pub async fn wait_for_load(
        &self,
        window: &Window,
        tab_id: &str,
        timeout_ms: Option<u32>,
    ) -> IdeResult<BrowserPageInfo> {
        let limit = std::time::Duration::from_millis(u64::from(timeout_ms.unwrap_or(15_000).clamp(200, 30_000)));
        let deadline = tokio::time::Instant::now() + limit;
        loop {
            let info = self.page_info(window, tab_id)?;
            if !info.loading || tokio::time::Instant::now() >= deadline {
                return Ok(info);
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// Runs a built-in automation bridge method (`getPage`, `snapshot`, `click`, `fill`,
    /// `selectOption`, `pressKey`, `hover`, `scroll`, `getConsole`, `getNetwork`, `checkWait`).
    pub async fn bridge_call(
        &self,
        window: &Window,
        tab_id: &str,
        method: &str,
        args: serde_json::Value,
    ) -> IdeResult<String> {
        let wv = self.get_webview(window, tab_id)?;
        call_bridge_method(&wv, method, &args, std::time::Duration::from_secs(10)).await
    }

    /// Evaluates JavaScript (sync expression or async/Promise) in `tab_id` and returns JSON.
    pub async fn evaluate_js(
        &self,
        window: &Window,
        tab_id: &str,
        expression: &str,
        timeout_ms: Option<u32>,
    ) -> IdeResult<String> {
        let wv = self.get_webview(window, tab_id)?;
        let limit = std::time::Duration::from_millis(u64::from(timeout_ms.unwrap_or(10_000).clamp(500, 30_000)));
        let deadline = tokio::time::Instant::now() + limit;
        let token = uuid::Uuid::new_v4().to_string();

        #[derive(Deserialize)]
        struct EvalStep {
            done: bool,
            #[serde(default)]
            ok: bool,
            #[serde(default)]
            value: serde_json::Value,
            #[serde(default)]
            error: Option<String>,
        }

        let start_raw = call_bridge_method(
            &wv,
            "startEval",
            &serde_json::json!([token, expression]),
            std::time::Duration::from_secs(5),
        )
        .await?;
        let mut step: EvalStep =
            serde_json::from_str(&start_raw).map_err(|e| IdeError::internal(format!("Invalid eval response: {e}")))?;

        while !step.done {
            if tokio::time::Instant::now() >= deadline {
                return Err(IdeError::internal(format!(
                    "Timed out after {}ms waiting for browser_evaluate result",
                    limit.as_millis()
                )));
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            let poll_raw =
                call_bridge_method(&wv, "pollEval", &serde_json::json!([token]), std::time::Duration::from_secs(5))
                    .await?;
            step = serde_json::from_str(&poll_raw)
                .map_err(|e| IdeError::internal(format!("Invalid eval poll response: {e}")))?;
        }

        if !step.ok {
            return Err(IdeError::invalid(step.error.unwrap_or_else(|| "JavaScript evaluation failed".into())));
        }
        let info = self.page_info(window, tab_id)?;
        Ok(serde_json::json!({
            "tabId": info.tab_id,
            "url": info.url,
            "title": info.title,
            "value": step.value,
        })
        .to_string())
    }

    /// Polls a page condition (`selector`, `text`, `gone`, `urlContains`, or document `load`).
    pub async fn wait_for(
        &self,
        window: &Window,
        tab_id: &str,
        args: serde_json::Value,
        timeout_ms: Option<u32>,
    ) -> IdeResult<String> {
        let wv = self.get_webview(window, tab_id)?;
        let limit = std::time::Duration::from_millis(u64::from(timeout_ms.unwrap_or(10_000).clamp(200, 30_000)));
        let deadline = tokio::time::Instant::now() + limit;

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct WaitCheck {
            matched: bool,
            url: String,
            title: String,
            ready_state: String,
        }

        let mut last: Option<WaitCheck> = None;
        loop {
            if let Ok(raw) = call_bridge_method(&wv, "checkWait", &args, std::time::Duration::from_secs(5)).await
                && let Ok(check) = serde_json::from_str::<WaitCheck>(&raw)
            {
                if check.matched {
                    return Ok(serde_json::json!({
                        "matched": true,
                        "tabId": tab_id,
                        "url": check.url,
                        "title": check.title,
                        "readyState": check.ready_state,
                    })
                    .to_string());
                }
                last = Some(check);
            }
            if tokio::time::Instant::now() >= deadline {
                let detail =
                    last.map(|c| format!(" (url={}, readyState={})", c.url, c.ready_state)).unwrap_or_default();
                return Err(IdeError::internal(format!(
                    "Timed out after {}ms waiting for condition{detail}",
                    limit.as_millis()
                )));
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }
}

#[cfg(target_os = "macos")]
fn install_macos_shortcut_monitor(app: tauri::AppHandle, sink: SharedSink) {
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags};
    use std::ptr::NonNull;
    use std::sync::OnceLock;

    static INSTALLED: OnceLock<()> = OnceLock::new();
    INSTALLED.get_or_init(|| {
        let block = RcBlock::new(move |event_ptr: NonNull<NSEvent>| -> *mut NSEvent {
            let event = unsafe { event_ptr.as_ref() };
            let flags = event.modifierFlags();
            if !flags.contains(NSEventModifierFlags::Command) {
                return event_ptr.as_ptr();
            }
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                return event_ptr.as_ptr();
            };
            let Some(ns_win) = event.window(mtm) else {
                return event_ptr.as_ptr();
            };
            let win_addr = objc2::rc::Retained::as_ptr(&ns_win) as usize;
            let host_label = app
                .try_state::<crate::state::AppState>()
                .and_then(|state| state.browser.native_hosts.lock().get(&win_addr).cloned());
            let Some(host_label) = host_label else {
                return event_ptr.as_ptr();
            };

            let Some(chars) = event.charactersIgnoringModifiers() else {
                return event_ptr.as_ptr();
            };
            let raw_key = chars.to_string();
            let lower = raw_key.to_ascii_lowercase();
            let shift = flags.contains(NSEventModifierFlags::Shift);
            let ctrl = flags.contains(NSEventModifierFlags::Control);
            let alt = flags.contains(NSEventModifierFlags::Option);

            // Keep standard in-page text editing and zoom shortcuts inside the webpage.
            if !shift
                && !ctrl
                && !alt
                && matches!(lower.as_str(), "c" | "v" | "x" | "a" | "z" | "f" | "r" | "=" | "+" | "-" | "0")
            {
                return event_ptr.as_ptr();
            }

            if let Some(host_wv) = app.get_webview_window(&host_label) {
                let _ = host_wv.set_focus();
            }
            sink.emit(IdeEvent::BrowserShortcut { window: host_label, key: raw_key, meta: true, ctrl, alt, shift });
            std::ptr::null_mut()
        });
        let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &block) };
        // Keep monitor alive for the lifetime of the process once the user enables the browser.
        std::mem::forget(monitor);
    });
}

#[cfg(target_os = "macos")]
async fn capture_webview_bytes(
    wv: &WebviewWindow,
    file_type: objc2_app_kit::NSBitmapImageFileType,
    timeout: std::time::Duration,
) -> Option<Vec<u8>> {
    use block2::RcBlock;
    use objc2_app_kit::{NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::WKWebView;
    use std::ptr::NonNull;
    use tokio::sync::oneshot;

    let (tx, rx) = oneshot::channel::<Option<Vec<u8>>>();
    let tx = std::sync::Arc::new(Mutex::new(Some(tx)));

    if wv
        .with_webview(move |platform| {
            let wk_ptr = platform.inner() as *mut WKWebView;
            if wk_ptr.is_null() {
                if let Some(sender) = tx.lock().take() {
                    let _ = sender.send(None);
                }
                return;
            }
            let tx_cb = tx.clone();
            let handler = RcBlock::new(move |image: *mut NSImage, err: *mut NSError| {
                let Some(sender) = tx_cb.lock().take() else { return };
                if !err.is_null() || image.is_null() {
                    let _ = sender.send(None);
                    return;
                }
                let encoded = unsafe {
                    let img = &*image;
                    img.TIFFRepresentation()
                        .and_then(|tiff| NSBitmapImageRep::imageRepWithData(&tiff))
                        .and_then(|bmp| {
                            let props = NSDictionary::new();
                            bmp.representationUsingType_properties(file_type, &props)
                        })
                        .map(|data| data.to_vec())
                };
                let _ = sender.send(encoded);
            });
            unsafe {
                let wk: &WKWebView = &*wk_ptr;
                let block_ptr = NonNull::from(&*handler).cast();
                wk.takeSnapshotWithConfiguration_completionHandler(None, block_ptr.as_ref());
            }
        })
        .is_err()
    {
        return None;
    }

    tokio::time::timeout(timeout, rx).await.ok()?.ok()?
}

#[cfg(target_os = "macos")]
async fn snapshot_webview(wv: &WebviewWindow) -> IdeResult<Option<String>> {
    use base64::Engine as _;
    use objc2_app_kit::NSBitmapImageFileType;

    let Some(bytes) =
        capture_webview_bytes(wv, NSBitmapImageFileType::JPEG, std::time::Duration::from_millis(450)).await
    else {
        return Ok(None);
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(Some(format!("data:image/jpeg;base64,{b64}")))
}

#[cfg(not(target_os = "macos"))]
async fn snapshot_webview(_wv: &WebviewWindow) -> IdeResult<Option<String>> {
    Ok(None)
}

#[cfg(target_os = "macos")]
async fn screenshot_webview_png(wv: &WebviewWindow) -> IdeResult<String> {
    use base64::Engine as _;
    use objc2_app_kit::NSBitmapImageFileType;

    let bytes = capture_webview_bytes(wv, NSBitmapImageFileType::PNG, std::time::Duration::from_secs(3))
        .await
        .ok_or_else(|| IdeError::internal("Failed to capture browser viewport screenshot"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[cfg(not(target_os = "macos"))]
async fn screenshot_webview_png(_wv: &WebviewWindow) -> IdeResult<String> {
    Err(IdeError::unavailable("Browser viewport screenshot is currently supported on macOS"))
}

#[cfg(target_os = "macos")]
async fn eval_js_raw(wv: &WebviewWindow, script: String, timeout: std::time::Duration) -> IdeResult<String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSError, NSString};
    use objc2_web_kit::WKWebView;
    use std::ptr::NonNull;
    use tokio::sync::oneshot;

    let (tx, rx) = oneshot::channel::<Result<String, String>>();
    let tx = std::sync::Arc::new(Mutex::new(Some(tx)));

    wv.with_webview(move |platform| {
        let wk_ptr = platform.inner() as *mut WKWebView;
        if wk_ptr.is_null() {
            if let Some(sender) = tx.lock().take() {
                let _ = sender.send(Err("WKWebView handle is null".into()));
            }
            return;
        }
        let js = NSString::from_str(&script);
        let tx_cb = tx.clone();
        let handler = RcBlock::new(move |val: *mut AnyObject, err: *mut NSError| {
            let Some(sender) = tx_cb.lock().take() else { return };
            if !err.is_null() {
                let msg = unsafe { &*err }.localizedDescription().to_string();
                let _ = sender.send(Err(msg));
                return;
            }
            if val.is_null() {
                let _ = sender.send(Err("Empty evaluation result".into()));
                return;
            }
            let ns_str = unsafe { &*(val as *const NSString) };
            let _ = sender.send(Ok(ns_str.to_string()));
        });
        unsafe {
            let wk: &WKWebView = &*wk_ptr;
            let block_ptr = NonNull::from(&*handler).cast();
            wk.evaluateJavaScript_completionHandler(&js, Some(block_ptr.as_ref()));
        }
    })
    .map_err(|e| IdeError::internal(format!("with_webview failed: {e}")))?;

    tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| IdeError::internal("Timed out evaluating JavaScript in built-in browser"))?
        .map_err(|_| IdeError::internal("Browser JavaScript evaluation channel closed"))?
        .map_err(IdeError::internal)
}

#[cfg(not(target_os = "macos"))]
async fn eval_js_raw(_wv: &WebviewWindow, _script: String, _timeout: std::time::Duration) -> IdeResult<String> {
    Err(IdeError::unavailable("Built-in browser automation is currently supported on macOS"))
}

async fn call_bridge_method(
    wv: &WebviewWindow,
    method: &str,
    args: &serde_json::Value,
    timeout: std::time::Duration,
) -> IdeResult<String> {
    const ALLOWED_METHODS: &[&str] = &[
        "getPage",
        "snapshot",
        "click",
        "fill",
        "selectOption",
        "pressKey",
        "hover",
        "scroll",
        "checkWait",
        "getConsole",
        "getNetwork",
        "startEval",
        "pollEval",
    ];
    if !ALLOWED_METHODS.contains(&method) {
        return Err(IdeError::invalid(format!("Unsupported browser bridge method: {method}")));
    }
    let method_json =
        serde_json::to_string(method).map_err(|e| IdeError::internal(format!("Failed to encode method: {e}")))?;
    let args_json =
        serde_json::to_string(args).map_err(|e| IdeError::internal(format!("Failed to encode args: {e}")))?;
    let spread = matches!(method, "startEval" | "pollEval");
    let invoke = if spread {
        format!("api[{method_json}](...({args_json}))")
    } else {
        format!("api[{method_json}]({args_json})")
    };
    let script = format!(
        r#"(() => {{
  try {{
    if (!window.__openideaBrowser) {{
      {BRIDGE_SCRIPT}
    }}
    const api = window.__openideaBrowser;
    const result = {invoke};
    return JSON.stringify({{ ok: true, result }});
  }} catch (e) {{
    return JSON.stringify({{ ok: false, error: e && e.message ? String(e.message) : String(e) }});
  }}
}})()"#
    );

    let raw = eval_js_raw(wv, script, timeout).await?;
    #[derive(Deserialize)]
    struct BridgeResponse {
        ok: bool,
        #[serde(default)]
        result: serde_json::Value,
        #[serde(default)]
        error: Option<String>,
    }
    let parsed: BridgeResponse =
        serde_json::from_str(&raw).map_err(|e| IdeError::internal(format!("Invalid browser bridge payload: {e}")))?;
    if !parsed.ok {
        return Err(IdeError::invalid(parsed.error.unwrap_or_else(|| "Browser action failed".into())));
    }
    serde_json::to_string(&parsed.result).map_err(|e| IdeError::internal(format!("Failed to encode result: {e}")))
}

#[cfg(target_os = "macos")]
async fn extract_page_from_webview(wv: &WebviewWindow, info: BrowserPageInfo) -> IdeResult<BrowserPageContent> {
    let raw = call_bridge_method(wv, "getPage", &serde_json::json!({}), std::time::Duration::from_secs(5)).await?;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Extracted {
        url: String,
        title: String,
        text: String,
        selection: String,
        html_length: u32,
    }
    let parsed: Extracted =
        serde_json::from_str(&raw).map_err(|e| IdeError::internal(format!("Invalid page payload: {e}")))?;
    Ok(BrowserPageContent {
        tab_id: info.tab_id,
        url: parsed.url,
        title: parsed.title,
        text: parsed.text,
        selection: parsed.selection,
        html_length: parsed.html_length,
    })
}

#[cfg(not(target_os = "macos"))]
async fn extract_page_from_webview(_wv: &WebviewWindow, info: BrowserPageInfo) -> IdeResult<BrowserPageContent> {
    Ok(BrowserPageContent {
        tab_id: info.tab_id,
        url: info.url,
        title: info.title,
        text: String::new(),
        selection: String::new(),
        html_length: 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_http_and_https_including_loopback() {
        assert_eq!(
            validate_browser_url("https://example.com/docs", None).unwrap().as_str(),
            "https://example.com/docs"
        );
        assert_eq!(validate_browser_url("http://localhost:5173/", None).unwrap().as_str(), "http://localhost:5173/");
        assert_eq!(
            validate_browser_url("http://127.0.0.1:8080/api", None).unwrap().as_str(),
            "http://127.0.0.1:8080/api"
        );
    }

    #[test]
    fn rejects_disallowed_schemes_credentials_and_app_origin() {
        assert!(validate_browser_url("", None).is_err());
        assert!(validate_browser_url("file:///etc/passwd", None).is_err());
        assert!(validate_browser_url("javascript:alert(1)", None).is_err());
        assert!(validate_browser_url("data:text/html,hi", None).is_err());
        assert!(validate_browser_url("tauri://localhost/index.html", None).is_err());
        assert!(validate_browser_url("https://user:pass@example.com", None).is_err());
        assert!(validate_browser_url("http://localhost:1420/foo", Some("http://localhost:1420/")).is_err());
    }
}
