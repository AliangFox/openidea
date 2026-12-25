/**
 * Built-in browser preferences (Settings › Tools › Web Browsers and Preview).
 * Disabled by default so opening a project never initializes or loads the
 * browser until the user explicitly enables it.
 */
import { create } from "zustand";

export interface BrowserSettings {
  /** Whether the built-in browser tool window and native webview host are enabled. */
  enabled: boolean;
}

export const BROWSER_SETTINGS_KEY = "openidea.browser.v1";

export const DEFAULT_BROWSER_SETTINGS: BrowserSettings = { enabled: false };

/** Validates stored settings; unknown or malformed values fall back to disabled. */
export function parseBrowserSettings(raw: string | null | undefined): BrowserSettings {
  if (!raw) return DEFAULT_BROWSER_SETTINGS;
  try {
    const v = JSON.parse(raw) as Partial<BrowserSettings> | null;
    return { enabled: v?.enabled === true };
  } catch {
    return DEFAULT_BROWSER_SETTINGS;
  }
}

function load(): BrowserSettings {
  try {
    return parseBrowserSettings(globalThis.localStorage?.getItem(BROWSER_SETTINGS_KEY));
  } catch {
    return DEFAULT_BROWSER_SETTINGS;
  }
}

export const useBrowserSettings = create<BrowserSettings>(() => load());

export function updateBrowserSettings(patch: Partial<BrowserSettings>) {
  useBrowserSettings.setState(patch);
  try {
    globalThis.localStorage?.setItem(BROWSER_SETTINGS_KEY, JSON.stringify(useBrowserSettings.getState()));
  } catch {
    // Storage unavailable: the setting lasts for this session.
  }
}

/** Picks up changes saved by another window (such as the Settings window). */
export function syncBrowserSettingsFromStorage(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === BROWSER_SETTINGS_KEY) useBrowserSettings.setState(load(), true);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
