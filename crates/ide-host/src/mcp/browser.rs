//! Built-in browser tools for AI agents (`Browser` group, desktop-only).
//!
//! Respects the user's explicit opt-in setting: when the built-in browser is
//! disabled, `browser_list_tabs` reports `{ enabled: false, tabs: [] }` and
//! `browser_get_page` / `browser_open_url` fail cleanly without enabling it
//! behind the user's back.

use super::tool::{Call, Output, Param, ParamType, Tool};
use ide_core::{IdeError, IdeResult, event::McpUiRequest};
use serde_json::json;

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "browser_list_tabs",
            "Lists tabs currently open in OpenIDEA's built-in browser, along with whether the built-in browser is enabled.",
            list_tabs,
        ),
        Tool::new(
            "browser_get_page",
            "Reads observable page information (URL, title, visible text, current selection, and HTML length) from an open tab in OpenIDEA's built-in browser. Requires the user to have enabled the built-in browser.",
            get_page,
        )
        .param(Param::optional(
            "tabId",
            ParamType::String,
            "Target browser tab id from browser_list_tabs; defaults to the active tab",
        )),
        Tool::new(
            "browser_open_url",
            "Opens an HTTP or HTTPS URL in OpenIDEA's built-in browser. Requires the user to have enabled the built-in browser in Settings › Tools › Web Browsers and Preview.",
            open_url,
        )
        .write()
        .param(Param::required("url", ParamType::String, "HTTP or HTTPS URL to open"))
        .param(Param::optional(
            "newTab",
            ParamType::Boolean,
            "Open in a new tab instead of navigating the active tab (default false)",
        )),
    ]
}

async fn run_ui_action(call: &Call, request: McpUiRequest) -> IdeResult<Output> {
    call.needs_window()?;
    let value = call.ask_value(request).await?;
    match value {
        Some(raw) if !raw.is_empty() => Ok(Output::text(raw)),
        _ => Output::json(json!({ "ok": true })),
    }
}

async fn list_tabs(call: Call) -> IdeResult<Output> {
    run_ui_action(
        &call,
        McpUiRequest::BrowserAction { action: "list_tabs".into(), tab_id: None, url: None, new_tab: None },
    )
    .await
}

async fn get_page(call: Call) -> IdeResult<Output> {
    let tab_id = call.opt_str("tabId")?;
    run_ui_action(&call, McpUiRequest::BrowserAction { action: "get_page".into(), tab_id, url: None, new_tab: None })
        .await
}

async fn open_url(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let url = call.str("url")?;
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(IdeError::invalid("url cannot be empty"));
    }
    let new_tab = call.flag("newTab", false)?;
    run_ui_action(
        &call,
        McpUiRequest::BrowserAction {
            action: "open_url".into(),
            tab_id: None,
            url: Some(trimmed.to_owned()),
            new_tab: Some(new_tab),
        },
    )
    .await
}
