/**
 * Opt-in built-in browser feature (Agents-style architecture: lightweight
 * right-sidebar tab list + draggable/splittable center editor tabs).
 *
 * Disabled by default: opening a project neither registers the tool window /
 * editor kind nor creates any native webviews. Enabling it in Settings › Tools
 * › Web Browsers and Preview (or invoking the "Built-in Browser" action)
 * activates it on demand; disabling it tears down every browser webview.
 */
import { registerActions } from "@/platform/actions";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { lazyComponent } from "@/ui";
import { registerEditorKind, registerToolWindow, toolWindowService } from "@/workbench/contributions";
import { BROWSER_EDITOR_KIND, openBrowserEditorTab, openNewBrowserEditorTab } from "./core/openTab";
import { clearBrowserTabs, removeBrowserTab, updateBrowserTab, useBrowserStore } from "./core/store";
import { parseBrowserAddress } from "./core/url";
import { syncBrowserSettingsFromStorage, updateBrowserSettings, useBrowserSettings } from "./settings";

const LazyBrowserSidebarView = lazyComponent(() => import("./ui/BrowserSidebarView").then((m) => m.BrowserSidebarView));
const LazyBrowserEditorTab = lazyComponent(() => import("./ui/BrowserEditorTab").then((m) => m.BrowserEditorTab));

interface McpBrowserActionArg {
  action: "list_tabs" | "get_page" | "open_url" | string;
  tabId?: string | null;
  url?: string | null;
  newTab?: boolean;
  onResult?: (value: string) => void;
}

const DISABLED_BROWSER_ERROR =
  "Built-in browser is disabled. Ask the user to enable it in Settings › Tools › Web Browsers and Preview (or run the 'Built-in Browser' action).";

async function handleMcpBrowserAction(arg: McpBrowserActionArg): Promise<void> {
  const enabled = useBrowserSettings.getState().enabled;
  if (arg.action === "list_tabs") {
    const state = useBrowserStore.getState();
    arg.onResult?.(
      JSON.stringify({
        enabled,
        activeTabId: enabled ? state.activeTabId : null,
        tabs: enabled
          ? state.tabs.map((t) => ({
              tabId: t.id,
              url: t.url ?? null,
              title: t.title,
              loading: t.loading,
              attached: t.attached,
              active: t.id === state.activeTabId,
            }))
          : [],
      }),
    );
    return;
  }

  if (!enabled) {
    throw new Error(DISABLED_BROWSER_ERROR);
  }

  if (arg.action === "get_page") {
    if (!isTauri()) {
      throw new Error("Page extraction is only available in the desktop app.");
    }
    const state = useBrowserStore.getState();
    const targetId = arg.tabId || state.activeTabId;
    const tab = state.tabs.find((t) => t.id === targetId);
    if (!tab || !tab.attached) {
      throw new Error(
        targetId
          ? `Browser tab '${targetId}' has no loaded page.`
          : "No browser tab is currently loaded. Open a URL first.",
      );
    }
    const content = await call(commands.browserExtractPage(tab.id));
    arg.onResult?.(JSON.stringify(content));
    return;
  }

  if (arg.action === "open_url") {
    const rawUrl = arg.url ?? "";
    const parsed = parseBrowserAddress(rawUrl, window.location.origin);
    if (!parsed.ok) {
      throw new Error(`Invalid browser URL (${parsed.reason}): ${rawUrl}`);
    }
    const state = useBrowserStore.getState();
    const existing = !arg.newTab ? state.tabs.find((t) => t.id === state.activeTabId) : undefined;
    const tab = existing ?? openNewBrowserEditorTab(parsed.target.url, { focus: false });
    if (existing) {
      updateBrowserTab(existing.id, (t) => ({
        ...t,
        url: parsed.target.url,
        title: parsed.target.title,
        loading: true,
        restoreUrl: undefined,
        addressFailure: undefined,
        error: undefined,
        addressRevision: t.addressRevision + 1,
      }));
      openBrowserEditorTab(existing.id, { focus: false });
      if (isTauri() && existing.attached) {
        await call(commands.browserNavigate(existing.id, parsed.target.url));
      }
    }
    arg.onResult?.(
      JSON.stringify({
        tabId: tab.id,
        url: parsed.target.url,
        title: parsed.target.title,
        loading: true,
      }),
    );
    return;
  }

  throw new Error(`Unsupported browser action: ${arg.action}`);
}

function mountBrowserFeature(): () => void {
  const disposers: Array<() => void> = [
    registerEditorKind({
      kind: BROWSER_EDITOR_KIND,
      component: LazyBrowserEditorTab,
      title: (input) => {
        const tabId = (input.data as { tabId?: string } | undefined)?.tabId;
        return useBrowserStore.getState().tabs.find((t) => t.id === tabId)?.title ?? "Browser";
      },
      icon: () => "web",
      keepAlive: true,
      singleton: true,
      standalone: true,
      listedInRecent: true,
      restorable: false,
      onClose: (input) => {
        const tabId = (input.data as { tabId?: string } | undefined)?.tabId;
        if (!tabId) return;
        const tab = useBrowserStore.getState().tabs.find((t) => t.id === tabId);
        if (isTauri() && tab?.attached) {
          void call(commands.browserClose(tabId)).catch(() => {});
        }
        removeBrowserTab(tabId);
      },
    }),
    registerToolWindow({
      id: "browser",
      title: "Browser",
      icon: "web",
      anchor: "right",
      order: 65,
      stripe: "onUse",
      sessionContent: true,
      requiresProject: false,
      component: LazyBrowserSidebarView,
    }),
    registerActions([
      {
        id: "browser.newTab",
        title: "New Browser Tab",
        description: "Open a new tab in the built-in browser",
        category: "View",
        icon: "web",
        keywords: ["browser", "web", "tab", "url"],
        run: ({ arg }) => {
          const url = typeof arg === "string" ? arg : undefined;
          openNewBrowserEditorTab(url);
        },
      },
    ]),
    onIdeEvent("browserState", (e) => {
      updateBrowserTab(e.tabId, (t) => ({
        ...t,
        url: e.url || t.url,
        title: e.title || t.title,
        loading: e.loading,
        addressRevision: e.url && e.url !== t.url ? t.addressRevision + 1 : t.addressRevision,
      }));
    }),
    onIdeEvent("browserOpenTab", (e) => {
      openNewBrowserEditorTab(e.url);
    }),
    onIdeEvent("browserShortcut", (e) => {
      const code = /^[a-zA-Z]$/.test(e.key) ? `Key${e.key.toUpperCase()}` : /^\d$/.test(e.key) ? `Digit${e.key}` : "";
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: e.key,
          code,
          metaKey: e.meta,
          ctrlKey: e.ctrl,
          altKey: e.alt,
          shiftKey: e.shift,
          bubbles: true,
          cancelable: true,
        }),
      );
    }),
  ];

  return () => {
    disposers.reverse().forEach((d) => d());
    clearBrowserTabs();
    if (isTauri()) {
      void call(commands.browserCloseAll()).catch(() => {});
    }
  };
}

export function activate(): () => void {
  let unmountFeature: (() => void) | null = null;

  const syncEnabled = (enabled: boolean) => {
    if (enabled && !unmountFeature) {
      unmountFeature = mountBrowserFeature();
    } else if (!enabled && unmountFeature) {
      unmountFeature();
      unmountFeature = null;
    }
  };

  syncEnabled(useBrowserSettings.getState().enabled);

  const disposers: Array<() => void> = [
    syncBrowserSettingsFromStorage(),
    useBrowserSettings.subscribe((s, prev) => {
      if (s.enabled !== prev.enabled) syncEnabled(s.enabled);
    }),
    // Lightweight entry point so users can explicitly enable & open the browser via Find Action.
    registerActions([
      {
        id: "browser.open",
        title: "Built-in Browser",
        description: "Enable and open the built-in browser tool window",
        category: "View",
        icon: "web",
        keywords: ["browser", "web", "webview", "preview", "url"],
        run: ({ arg }) => {
          if (!useBrowserSettings.getState().enabled) {
            updateBrowserSettings({ enabled: true });
          }
          if (typeof arg === "string" && arg.trim() !== "") {
            openNewBrowserEditorTab(arg.trim());
          } else {
            toolWindowService().show("browser", true);
            if (useBrowserStore.getState().tabs.length === 0) {
              openNewBrowserEditorTab();
            }
          }
        },
      },
      {
        id: "browser.mcpAction",
        title: "Built-in Browser MCP Action",
        hidden: true,
        run: async ({ arg }) => {
          await handleMcpBrowserAction((arg ?? {}) as McpBrowserActionArg);
        },
      },
    ]),
  ];

  return () => {
    disposers.reverse().forEach((d) => d());
    unmountFeature?.();
    unmountFeature = null;
  };
}
