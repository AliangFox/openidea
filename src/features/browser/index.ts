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
import {
  BROWSER_EDITOR_KIND,
  closeBrowserEditorTab,
  openBrowserEditorTab,
  openNewBrowserEditorTab,
} from "./core/openTab";
import { clearBrowserTabs, removeBrowserTab, updateBrowserTab, useBrowserStore, type BrowserTab } from "./core/store";
import { parseBrowserAddress } from "./core/url";
import { syncBrowserSettingsFromStorage, updateBrowserSettings, useBrowserSettings } from "./settings";

const LazyBrowserSidebarView = lazyComponent(() => import("./ui/BrowserSidebarView").then((m) => m.BrowserSidebarView));
const LazyBrowserEditorTab = lazyComponent(() => import("./ui/BrowserEditorTab").then((m) => m.BrowserEditorTab));

interface McpBrowserActionArg {
  action: string;
  tabId?: string | null;
  url?: string | null;
  newTab?: boolean;
  params?: Record<string, unknown>;
  onResult?: (value: string) => void;
}

const DISABLED_BROWSER_ERROR =
  "Built-in browser is disabled. Ask the user to enable it in Settings › Tools › Web Browsers and Preview (or run the 'Built-in Browser' action).";

function formatTabsSnapshot(enabled: boolean) {
  const state = useBrowserStore.getState();
  return {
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
  };
}

/** Waits for a newly created/navigated browser tab to attach its native webview. */
async function waitForTabAttach(tabId: string, timeoutMs = 8000): Promise<BrowserTab> {
  const check = () => useBrowserStore.getState().tabs.find((t) => t.id === tabId);
  const current = check();
  if (!current) throw new Error(`Browser tab '${tabId}' was closed.`);
  if (current.attached) return current;
  if (current.error) throw new Error(current.error);

  return new Promise<BrowserTab>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      const latest = check();
      if (latest?.attached) resolve(latest);
      else reject(new Error(latest?.error || `Timed out waiting for browser tab '${tabId}' to attach.`));
    }, timeoutMs);
    const unsub = useBrowserStore.subscribe((state) => {
      const latest = state.tabs.find((t) => t.id === tabId);
      if (!latest) {
        clearTimeout(timer);
        unsub();
        reject(new Error(`Browser tab '${tabId}' was closed.`));
      } else if (latest.attached) {
        clearTimeout(timer);
        unsub();
        resolve(latest);
      } else if (latest.error) {
        clearTimeout(timer);
        unsub();
        reject(new Error(latest.error));
      }
    });
  });
}

async function resolveAttachedTab(requestedTabId?: string | null): Promise<BrowserTab> {
  if (!isTauri()) {
    throw new Error("Built-in browser automation is only available in the desktop app.");
  }
  const state = useBrowserStore.getState();
  const targetId = requestedTabId || state.activeTabId;
  const tab = state.tabs.find((t) => t.id === targetId);
  if (!tab) {
    throw new Error(
      targetId
        ? `Browser tab '${targetId}' was not found. Call browser_list_tabs to see open tabs.`
        : "No browser tab is open. Call browser_open_url first.",
    );
  }
  if (tab.attached) return tab;
  if (tab.url) {
    return waitForTabAttach(tab.id);
  }
  throw new Error(
    tab.restoreUrl
      ? `Browser tab '${tab.id}' is an unloaded checkpoint (${tab.restoreUrl}). Call browser_open_url to load it.`
      : `Browser tab '${tab.id}' has no loaded page. Call browser_open_url first.`,
  );
}

function attachTabId(rawJson: string, tabId: string): string {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({ tabId, ...(parsed as Record<string, unknown>) });
    }
  } catch {
    // Fall through with original string.
  }
  return rawJson;
}

const BRIDGE_ACTION_METHODS: Record<string, string> = {
  get_page: "getPage",
  snapshot: "snapshot",
  click: "click",
  fill: "fill",
  select_option: "selectOption",
  press_key: "pressKey",
  hover: "hover",
  scroll: "scroll",
  console: "getConsole",
  network: "getNetwork",
};

async function handleMcpBrowserAction(arg: McpBrowserActionArg): Promise<void> {
  const enabled = useBrowserSettings.getState().enabled;
  if (arg.action === "list_tabs") {
    arg.onResult?.(JSON.stringify(formatTabsSnapshot(enabled)));
    return;
  }

  if (!enabled) {
    throw new Error(DISABLED_BROWSER_ERROR);
  }

  const params = arg.params && typeof arg.params === "object" ? arg.params : {};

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

    const waitForLoad = params.waitForLoad !== false;
    const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : 15000;
    if (isTauri()) {
      await waitForTabAttach(tab.id, Math.min(timeoutMs, 10000));
      if (waitForLoad) {
        const info = await call(commands.browserWaitForLoad(tab.id, timeoutMs));
        arg.onResult?.(
          JSON.stringify({
            tabId: info.tabId,
            url: info.url,
            title: info.title,
            loading: info.loading,
          }),
        );
        return;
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

  if (arg.action === "tabs") {
    const subAction = typeof params.action === "string" ? params.action : "";
    const state = useBrowserStore.getState();
    if (subAction === "new") {
      let initialUrl: string | undefined;
      if (arg.url && arg.url.trim() !== "") {
        const parsed = parseBrowserAddress(arg.url, window.location.origin);
        if (!parsed.ok) throw new Error(`Invalid browser URL (${parsed.reason}): ${arg.url}`);
        initialUrl = parsed.target.url;
      }
      const tab = openNewBrowserEditorTab(initialUrl, { focus: false });
      if (isTauri() && initialUrl) {
        await waitForTabAttach(tab.id, 10000);
        await call(commands.browserWaitForLoad(tab.id, 15000));
      }
      arg.onResult?.(JSON.stringify({ ok: true, tabId: tab.id, ...formatTabsSnapshot(true) }));
      return;
    }
    const targetId = arg.tabId || state.activeTabId;
    if (!targetId) throw new Error("No browser tab is open.");
    const tab = state.tabs.find((t) => t.id === targetId);
    if (!tab) throw new Error(`Browser tab '${targetId}' was not found.`);

    if (subAction === "select") {
      openBrowserEditorTab(tab.id, { focus: false });
      arg.onResult?.(JSON.stringify({ ok: true, tabId: tab.id, ...formatTabsSnapshot(true) }));
      return;
    }
    if (subAction === "close") {
      closeBrowserEditorTab(tab.id);
      arg.onResult?.(JSON.stringify({ ok: true, closedTabId: tab.id, ...formatTabsSnapshot(true) }));
      return;
    }
    if (subAction === "back" || subAction === "forward" || subAction === "reload") {
      const attached = await resolveAttachedTab(tab.id);
      if (subAction === "back") await call(commands.browserGoBack(attached.id));
      else if (subAction === "forward") await call(commands.browserGoForward(attached.id));
      else await call(commands.browserReload(attached.id));
      const info = await call(commands.browserWaitForLoad(attached.id, 10000));
      arg.onResult?.(JSON.stringify({ ok: true, ...info }));
      return;
    }
    throw new Error(`Unsupported browser tab action: ${subAction}`);
  }

  const bridgeMethod = BRIDGE_ACTION_METHODS[arg.action];
  if (bridgeMethod) {
    const tab = await resolveAttachedTab(arg.tabId);
    const raw = await call(commands.browserBridgeAction(tab.id, bridgeMethod, JSON.stringify(params)));
    arg.onResult?.(attachTabId(raw, tab.id));
    return;
  }

  if (arg.action === "wait") {
    const tab = await resolveAttachedTab(arg.tabId);
    const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : null;
    const raw = await call(commands.browserWaitFor(tab.id, JSON.stringify(params), timeoutMs));
    arg.onResult?.(raw);
    return;
  }

  if (arg.action === "evaluate") {
    const tab = await resolveAttachedTab(arg.tabId);
    const expression = typeof params.expression === "string" ? params.expression : "";
    if (!expression.trim()) throw new Error("expression cannot be empty");
    const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : null;
    const raw = await call(commands.browserEvaluate(tab.id, expression, timeoutMs));
    arg.onResult?.(raw);
    return;
  }

  if (arg.action === "screenshot") {
    const tab = await resolveAttachedTab(arg.tabId);
    const shot = await call(commands.browserScreenshot(tab.id));
    arg.onResult?.(
      JSON.stringify({
        tabId: shot.tabId,
        url: shot.url,
        title: shot.title,
        mimeType: shot.mimeType,
        __mcpContent: [
          {
            type: "text",
            text: JSON.stringify({
              tabId: shot.tabId,
              url: shot.url,
              title: shot.title,
              mimeType: shot.mimeType,
            }),
          },
          {
            type: "image",
            data: shot.dataBase64,
            mimeType: shot.mimeType,
          },
        ],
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
