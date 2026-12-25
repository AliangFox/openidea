/**
 * Opens and closes built-in browser tabs in OpenIDEA's center editor area
 * (same sidebar-list + editor-tabs workflow as Agents).
 */
import { call, commands, isTauri } from "@/platform/ipc";
import { maybeEditorService } from "@/workbench/contributions";
import { createBrowserTab, removeBrowserTab, selectBrowserTab, useBrowserStore, type BrowserTab } from "./store";

export const BROWSER_EDITOR_KIND = "browser-tab";

export function browserInputKey(tabId: string): string {
  return `browser:${tabId}`;
}

export function openBrowserEditorTab(tabId: string, options?: { focus?: boolean; side?: boolean }): void {
  selectBrowserTab(tabId);
  const editor = maybeEditorService();
  if (!editor) return;
  void editor.openInput(
    {
      kind: BROWSER_EDITOR_KIND,
      key: browserInputKey(tabId),
      data: { tabId },
      skipReopen: true,
    },
    { focus: options?.focus ?? true, side: options?.side },
  );
}

export function openNewBrowserEditorTab(
  initialUrl?: string,
  options?: { focus?: boolean; side?: boolean },
): BrowserTab {
  const tab = createBrowserTab(initialUrl);
  openBrowserEditorTab(tab.id, options);
  return tab;
}

export function closeBrowserEditorTab(tabId: string): void {
  const editor = maybeEditorService();
  if (editor?.closeInput) {
    void editor.closeInput(browserInputKey(tabId));
    return;
  }
  const tab = useBrowserStore.getState().tabs.find((t) => t.id === tabId);
  if (isTauri() && tab?.attached) {
    void call(commands.browserClose(tabId)).catch(() => {});
  }
  removeBrowserTab(tabId);
}
