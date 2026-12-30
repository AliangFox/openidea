//! Built-in browser reading and UI automation tools for AI agents (`Browser` group, desktop-only).
//!
//! Respects the user's explicit opt-in setting: when the built-in browser is
//! disabled, `browser_list_tabs` reports `{ enabled: false, tabs: [] }` and
//! other tools fail cleanly without enabling it behind the user's back.

use super::tool::{Call, Output, Param, ParamType, Tool};
use ide_core::{IdeError, IdeResult, event::McpUiRequest};
use serde_json::{Map, Value, json};

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "browser_list_tabs",
            "Lists tabs currently open in OpenIDEA's built-in browser, along with whether the built-in browser is enabled.",
            list_tabs,
        ),
        Tool::new(
            "browser_open_url",
            "Opens an HTTP or HTTPS URL in OpenIDEA's built-in browser and waits for the page to finish loading by default. Prefer this over launching an external system browser.",
            open_url,
        )
        .write()
        .param(Param::required("url", ParamType::String, "HTTP or HTTPS URL to open"))
        .param(Param::optional(
            "newTab",
            ParamType::Boolean,
            "Open in a new tab instead of navigating the active tab (default false)",
        ))
        .param(Param::optional(
            "waitForLoad",
            ParamType::Boolean,
            "Wait until the page finishes loading before returning (default true)",
        ))
        .param(Param::optional(
            "timeoutMs",
            ParamType::Integer,
            "Maximum time in milliseconds to wait for load (default 15000, max 30000)",
        )),
        Tool::new(
            "browser_tabs",
            "Manages tabs and navigation in OpenIDEA's built-in browser: select, close, new, back, forward, or reload.",
            tabs_action,
        )
        .write()
        .param(Param::required(
            "action",
            ParamType::String,
            "Tab action: select, close, new, back, forward, or reload",
        ))
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional("url", ParamType::String, "Optional HTTP(S) URL when action is 'new'")),
        Tool::new(
            "browser_get_page",
            "Reads observable page content (URL, title, readyState, visible text, selection, HTML length, and console/network error counts) from an open tab in OpenIDEA's built-in browser.",
            get_page,
        )
        .param(Param::optional(
            "tabId",
            ParamType::String,
            "Target browser tab id from browser_list_tabs; defaults to the active tab",
        ))
        .param(Param::optional(
            "selector",
            ParamType::String,
            "Optional CSS selector to read only a specific element instead of the whole document",
        ))
        .param(Param::optional(
            "includeHtml",
            ParamType::Boolean,
            "Include a bounded HTML snippet (up to 64 KB) in the response (default false)",
        ))
        .param(Param::optional(
            "maxTextLength",
            ParamType::Integer,
            "Maximum text characters to return (default 65536)",
        )),
        Tool::new(
            "browser_snapshot",
            "Captures a structured interactive DOM snapshot of an open built-in browser tab with stable element refs (e1, e2, ...) for use with browser_click, browser_fill, browser_select_option, browser_hover, and browser_scroll.",
            snapshot,
        )
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional(
            "selector",
            ParamType::String,
            "Optional CSS selector to scope the snapshot to a subtree",
        ))
        .param(Param::optional(
            "maxElements",
            ParamType::Integer,
            "Maximum interactive elements to return (default 150, max 500)",
        ))
        .param(Param::optional(
            "maxTextLength",
            ParamType::Integer,
            "Maximum visible text characters to include (default 16000)",
        )),
        Tool::new(
            "browser_click",
            "Clicks an element in OpenIDEA's built-in browser by element ref (from browser_snapshot), CSS selector, or visible text.",
            click,
        )
        .write()
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional("ref", ParamType::String, "Element ref from browser_snapshot (e.g. 'e12')"))
        .param(Param::optional("selector", ParamType::String, "CSS selector for the target element"))
        .param(Param::optional("text", ParamType::String, "Visible text or label of the element to click"))
        .param(Param::optional("doubleClick", ParamType::Boolean, "Dispatch a double-click (default false)")),
        Tool::new(
            "browser_fill",
            "Types or sets text in an input, textarea, or contenteditable element in OpenIDEA's built-in browser, dispatching native input/change events compatible with React and Vue.",
            fill,
        )
        .write()
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional("ref", ParamType::String, "Element ref from browser_snapshot"))
        .param(Param::optional("selector", ParamType::String, "CSS selector for the input element"))
        .param(Param::required("value", ParamType::String, "Text value to enter"))
        .param(Param::optional("clear", ParamType::Boolean, "Clear existing value before filling (default true)"))
        .param(Param::optional(
            "submit",
            ParamType::Boolean,
            "Press Enter / submit enclosing form after filling (default false)",
        )),
        Tool::new(
            "browser_select_option",
            "Selects an option in a <select> element in OpenIDEA's built-in browser by value, label, or 0-based index.",
            select_option,
        )
        .write()
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional("ref", ParamType::String, "Element ref from browser_snapshot"))
        .param(Param::optional("selector", ParamType::String, "CSS selector for the <select> element"))
        .param(Param::optional("value", ParamType::String, "Option value attribute to select"))
        .param(Param::optional("label", ParamType::String, "Visible option text/label to select"))
        .param(Param::optional("index", ParamType::Integer, "0-based option index to select")),
        Tool::new(
            "browser_press_key",
            "Presses a keyboard key (e.g. Enter, Escape, Tab, ArrowDown) with optional modifiers in OpenIDEA's built-in browser.",
            press_key,
        )
        .write()
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::required("key", ParamType::String, "KeyboardEvent.key value (e.g. 'Enter', 'Escape', 'Tab')"))
        .param(Param::optional("ref", ParamType::String, "Optional element ref to focus before pressing"))
        .param(Param::optional("selector", ParamType::String, "Optional CSS selector to focus before pressing"))
        .param(Param::optional("ctrl", ParamType::Boolean, "Hold Control modifier"))
        .param(Param::optional("alt", ParamType::Boolean, "Hold Alt/Option modifier"))
        .param(Param::optional("shift", ParamType::Boolean, "Hold Shift modifier"))
        .param(Param::optional("meta", ParamType::Boolean, "Hold Meta/Command modifier")),
        Tool::new(
            "browser_hover",
            "Moves the pointer over an element in OpenIDEA's built-in browser to trigger hover menus, tooltips, or styles.",
            hover,
        )
        .write()
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional("ref", ParamType::String, "Element ref from browser_snapshot"))
        .param(Param::optional("selector", ParamType::String, "CSS selector for the target element"))
        .param(Param::optional("text", ParamType::String, "Visible text of the element to hover")),
        Tool::new(
            "browser_scroll",
            "Scrolls the viewport or a target element in OpenIDEA's built-in browser.",
            scroll,
        )
        .write()
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional("ref", ParamType::String, "Optional element ref to scroll into view or scroll"))
        .param(Param::optional("selector", ParamType::String, "Optional CSS selector to scroll into view or scroll"))
        .param(Param::optional("x", ParamType::Integer, "Absolute horizontal scroll position in pixels"))
        .param(Param::optional("y", ParamType::Integer, "Absolute vertical scroll position in pixels"))
        .param(Param::optional("deltaX", ParamType::Integer, "Relative horizontal scroll delta in pixels"))
        .param(Param::optional("deltaY", ParamType::Integer, "Relative vertical scroll delta in pixels")),
        Tool::new(
            "browser_wait",
            "Waits until a condition holds in OpenIDEA's built-in browser: a visible CSS selector, visible text, URL substring, disappearance (gone=true), or document load.",
            wait_for,
        )
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional("selector", ParamType::String, "CSS selector to wait for visibility"))
        .param(Param::optional("text", ParamType::String, "Visible page text to wait for"))
        .param(Param::optional("urlContains", ParamType::String, "URL substring to wait for"))
        .param(Param::optional(
            "gone",
            ParamType::Boolean,
            "Invert the condition: wait until the selector, text, or URL substring is gone (default false)",
        ))
        .param(Param::optional(
            "timeoutMs",
            ParamType::Integer,
            "Maximum wait time in milliseconds (default 10000, max 30000)",
        )),
        Tool::new(
            "browser_evaluate",
            "Evaluates a JavaScript expression or async statement block inside an open tab in OpenIDEA's built-in browser and returns the JSON-serialized result. Useful for automated test assertions and inspecting page state.",
            evaluate,
        )
        .write()
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::required(
            "expression",
            ParamType::String,
            "JavaScript expression or async function body to execute in the page context",
        ))
        .param(Param::optional(
            "timeoutMs",
            ParamType::Integer,
            "Maximum evaluation time in milliseconds (default 10000, max 30000)",
        )),
        Tool::new(
            "browser_screenshot",
            "Captures a PNG screenshot of the current viewport in OpenIDEA's built-in browser for visual verification.",
            screenshot,
        )
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab")),
        Tool::new(
            "browser_console",
            "Reads captured console messages (log, info, warn, error, debug) and uncaught errors / unhandled promise rejections from an open built-in browser tab.",
            console_logs,
        )
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional(
            "level",
            ParamType::String,
            "Optional filter: log, info, warn, error, or debug",
        ))
        .param(Param::optional("clear", ParamType::Boolean, "Clear the console buffer after reading (default false)"))
        .param(Param::optional("limit", ParamType::Integer, "Maximum entries to return (default 100, max 200)")),
        Tool::new(
            "browser_network",
            "Reads captured fetch and XMLHttpRequest calls (method, URL, status, duration, errors) from an open built-in browser tab.",
            network_logs,
        )
        .param(Param::optional("tabId", ParamType::String, "Target browser tab id; defaults to the active tab"))
        .param(Param::optional("failedOnly", ParamType::Boolean, "Return only failed/non-2xx requests (default false)"))
        .param(Param::optional("clear", ParamType::Boolean, "Clear the network buffer after reading (default false)"))
        .param(Param::optional("limit", ParamType::Integer, "Maximum entries to return (default 100, max 100)")),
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

fn pick_params(call: &Call, keys: &[&str]) -> Option<Value> {
    let obj = call.args.as_object()?;
    let mut map = Map::new();
    for &key in keys {
        if let Some(v) = obj.get(key)
            && !v.is_null()
        {
            map.insert(key.to_owned(), v.clone());
        }
    }
    (!map.is_empty()).then_some(Value::Object(map))
}

fn browser_request(action: &str, tab_id: Option<String>, params: Option<Value>) -> McpUiRequest {
    McpUiRequest::BrowserAction { action: action.into(), tab_id, url: None, new_tab: None, params }
}

async fn list_tabs(call: Call) -> IdeResult<Output> {
    run_ui_action(&call, browser_request("list_tabs", None, None)).await
}

async fn open_url(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let url = call.str("url")?;
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(IdeError::invalid("url cannot be empty"));
    }
    let new_tab = call.flag("newTab", false)?;
    let params = pick_params(&call, &["waitForLoad", "timeoutMs"]);
    run_ui_action(
        &call,
        McpUiRequest::BrowserAction {
            action: "open_url".into(),
            tab_id: None,
            url: Some(trimmed.to_owned()),
            new_tab: Some(new_tab),
            params,
        },
    )
    .await
}

async fn tabs_action(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let action = call.str("action")?;
    if !matches!(action.as_str(), "select" | "close" | "new" | "back" | "forward" | "reload") {
        return Err(IdeError::invalid(format!(
            "Unsupported tab action '{action}'; expected select, close, new, back, forward, or reload"
        )));
    }
    let tab_id = call.opt_str("tabId")?;
    let url = call.opt_str("url")?;
    let params = pick_params(&call, &["action"]);
    run_ui_action(&call, McpUiRequest::BrowserAction { action: "tabs".into(), tab_id, url, new_tab: None, params })
        .await
}

async fn get_page(call: Call) -> IdeResult<Output> {
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["selector", "includeHtml", "maxTextLength"]);
    run_ui_action(&call, browser_request("get_page", tab_id, params)).await
}

async fn snapshot(call: Call) -> IdeResult<Output> {
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["selector", "maxElements", "maxTextLength"]);
    run_ui_action(&call, browser_request("snapshot", tab_id, params)).await
}

async fn click(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["ref", "selector", "text", "doubleClick"]);
    run_ui_action(&call, browser_request("click", tab_id, params)).await
}

async fn fill(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let _ = call.str("value")?;
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["ref", "selector", "text", "value", "clear", "submit"]);
    run_ui_action(&call, browser_request("fill", tab_id, params)).await
}

async fn select_option(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["ref", "selector", "value", "label", "index"]);
    run_ui_action(&call, browser_request("select_option", tab_id, params)).await
}

async fn press_key(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let key = call.str("key")?;
    if key.is_empty() {
        return Err(IdeError::invalid("key cannot be empty"));
    }
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["key", "ref", "selector", "ctrl", "alt", "shift", "meta"]);
    run_ui_action(&call, browser_request("press_key", tab_id, params)).await
}

async fn hover(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["ref", "selector", "text"]);
    run_ui_action(&call, browser_request("hover", tab_id, params)).await
}

async fn scroll(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["ref", "selector", "x", "y", "deltaX", "deltaY"]);
    run_ui_action(&call, browser_request("scroll", tab_id, params)).await
}

async fn wait_for(call: Call) -> IdeResult<Output> {
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["selector", "text", "urlContains", "gone", "timeoutMs"]);
    run_ui_action(&call, browser_request("wait", tab_id, params)).await
}

async fn evaluate(call: Call) -> IdeResult<Output> {
    call.require_trust()?;
    let expr = call.str("expression")?;
    if expr.trim().is_empty() {
        return Err(IdeError::invalid("expression cannot be empty"));
    }
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["expression", "timeoutMs"]);
    run_ui_action(&call, browser_request("evaluate", tab_id, params)).await
}

async fn screenshot(call: Call) -> IdeResult<Output> {
    let tab_id = call.opt_str("tabId")?;
    run_ui_action(&call, browser_request("screenshot", tab_id, None)).await
}

async fn console_logs(call: Call) -> IdeResult<Output> {
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["level", "clear", "limit"]);
    run_ui_action(&call, browser_request("console", tab_id, params)).await
}

async fn network_logs(call: Call) -> IdeResult<Output> {
    let tab_id = call.opt_str("tabId")?;
    let params = pick_params(&call, &["failedOnly", "clear", "limit"]);
    run_ui_action(&call, browser_request("network", tab_id, params)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_tool_catalog_has_read_and_write_annotations() {
        let all = tools();
        let read_only: Vec<&str> =
            all.iter().filter(|t| t.metadata.read_only).map(|t| t.metadata.name.as_str()).collect();
        let writable: Vec<&str> =
            all.iter().filter(|t| !t.metadata.read_only).map(|t| t.metadata.name.as_str()).collect();
        assert_eq!(
            read_only,
            vec![
                "browser_list_tabs",
                "browser_get_page",
                "browser_snapshot",
                "browser_wait",
                "browser_screenshot",
                "browser_console",
                "browser_network",
            ]
        );
        assert_eq!(
            writable,
            vec![
                "browser_open_url",
                "browser_tabs",
                "browser_click",
                "browser_fill",
                "browser_select_option",
                "browser_press_key",
                "browser_hover",
                "browser_scroll",
                "browser_evaluate",
            ]
        );
    }
}
