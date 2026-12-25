/**
 * Multi-tab state, recent URL history, and explicit-restore checkpoints for the
 * built-in browser. Saved tabs are restored as explicit-restore checkpoints so
 * opening a project never auto-loads any web page in the background.
 */
import { create } from "zustand";
import type { BrowserAddressFailure } from "./url";

export type BrowserViewportMode = "full" | "mobile";

export interface BrowserRecentEntry {
  url: string;
  title: string;
}

export interface BrowserTab {
  id: string;
  /** Currently active URL (undefined before the user navigates or restores). */
  url?: string;
  /** Observed page title or hostname. */
  title: string;
  /** Whether a navigation is currently in flight. */
  loading: boolean;
  /** Whether a native child webview has been created for this tab. */
  attached: boolean;
  /** Saved URL offered for explicit restoration before loading. */
  restoreUrl?: string;
  /** Validation error from the last address-bar submission. */
  addressFailure?: BrowserAddressFailure;
  /** Native/backend load error message, if any. */
  error?: string;
  /** Revision bumped whenever the canonical URL changes, syncing the address input. */
  addressRevision: number;
}

interface BrowserStoreState {
  tabs: BrowserTab[];
  activeTabId: string | null;
  recent: BrowserRecentEntry[];
  viewportMode: BrowserViewportMode;
  /** Extracted page info drawer content for the active tab, when requested. */
  extracted: {
    tabId: string;
    url: string;
    title: string;
    text: string;
    selection: string;
    htmlLength: number;
  } | null;
}

const RECENT_KEY = "openidea.browser.recent.v1";
const TABS_KEY = "openidea.browser.tabs.v1";
const MAX_RECENT = 20;

let tabSeq = 0;

function nextTabId(): string {
  tabSeq += 1;
  return `tab-${Date.now().toString(36)}-${tabSeq}`;
}

function loadRecent(): BrowserRecentEntry[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is BrowserRecentEntry => Boolean(x && typeof x === "object" && typeof x.url === "string"))
      .map((x) => ({ url: x.url, title: typeof x.title === "string" && x.title ? x.title : x.url }))
      .slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

function saveRecent(recent: BrowserRecentEntry[]) {
  try {
    globalThis.localStorage?.setItem(RECENT_KEY, JSON.stringify(recent.slice(0, MAX_RECENT)));
  } catch {
    // Ignore storage errors.
  }
}

function loadSavedCheckpoints(): BrowserTab[] {
  try {
    const raw = globalThis.localStorage?.getItem(TABS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is { url: string; title?: string } =>
        Boolean(x && typeof x === "object" && typeof x.url === "string"),
      )
      .slice(0, 12)
      .map((x) => ({
        id: nextTabId(),
        title: typeof x.title === "string" && x.title ? x.title : x.url,
        loading: false,
        attached: false,
        restoreUrl: x.url,
        addressRevision: 0,
      }));
  } catch {
    return [];
  }
}

function persistCheckpoints(tabs: BrowserTab[]) {
  try {
    const items = tabs
      .map((t) => ({ url: t.url ?? t.restoreUrl, title: t.title }))
      .filter((x): x is { url: string; title: string } => Boolean(x.url));
    globalThis.localStorage?.setItem(TABS_KEY, JSON.stringify(items.slice(0, 12)));
  } catch {
    // Ignore storage errors.
  }
}

const initialCheckpoints = loadSavedCheckpoints();

export const useBrowserStore = create<BrowserStoreState>(() => ({
  tabs: initialCheckpoints,
  activeTabId: initialCheckpoints[0]?.id ?? null,
  recent: loadRecent(),
  viewportMode: "full",
  extracted: null,
}));

export function createBrowserTab(initialUrl?: string): BrowserTab {
  const tab: BrowserTab = {
    id: nextTabId(),
    url: initialUrl,
    title: initialUrl ? initialUrl : "New Tab",
    loading: Boolean(initialUrl),
    attached: false,
    addressRevision: 0,
  };
  useBrowserStore.setState((s) => {
    const tabs = [...s.tabs, tab];
    persistCheckpoints(tabs);
    return { tabs, activeTabId: tab.id };
  });
  return tab;
}

export function selectBrowserTab(tabId: string) {
  useBrowserStore.setState((s) => (s.tabs.some((t) => t.id === tabId) ? { activeTabId: tabId } : s));
}

export function updateBrowserTab(tabId: string, updater: (tab: BrowserTab) => BrowserTab) {
  useBrowserStore.setState((s) => {
    const tabs = s.tabs.map((t) => (t.id === tabId ? updater(t) : t));
    persistCheckpoints(tabs);
    return { tabs };
  });
}

export function recordRecentUrl(url: string, title?: string) {
  useBrowserStore.setState((s) => {
    const entry: BrowserRecentEntry = { url, title: title || url };
    const recent = [entry, ...s.recent.filter((r) => r.url !== url)].slice(0, MAX_RECENT);
    saveRecent(recent);
    return { recent };
  });
}

export function clearRecentUrls() {
  saveRecent([]);
  useBrowserStore.setState({ recent: [] });
}

export function toggleBrowserViewportMode() {
  useBrowserStore.setState((s) => ({
    viewportMode: s.viewportMode === "full" ? "mobile" : "full",
  }));
}

export function removeBrowserTab(tabId: string) {
  useBrowserStore.setState((s) => {
    const idx = s.tabs.findIndex((t) => t.id === tabId);
    if (idx < 0) return s;
    const tabs = s.tabs.filter((t) => t.id !== tabId);
    let activeTabId = s.activeTabId;
    if (activeTabId === tabId) {
      activeTabId = tabs[Math.min(idx, tabs.length - 1)]?.id ?? null;
    }
    const extracted = s.extracted?.tabId === tabId ? null : s.extracted;
    persistCheckpoints(tabs);
    return { tabs, activeTabId, extracted };
  });
}

export function clearBrowserTabs() {
  useBrowserStore.setState({ tabs: [], activeTabId: null, extracted: null });
}

export function setExtractedPage(extracted: BrowserStoreState["extracted"]) {
  useBrowserStore.setState({ extracted });
}
