/**
 * Right-sidebar Browser panel: lightweight tab list (matching Agents' sidebar
 * + center editor-tabs workflow). Clicking any item opens or focuses its
 * draggable browser tab in the center editor area.
 */
import { useState, type FormEvent } from "react";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { Icon, IconButton } from "@/ui";
import { closeBrowserEditorTab, openBrowserEditorTab, openNewBrowserEditorTab } from "../core/openTab";
import { clearRecentUrls, useBrowserStore } from "../core/store";
import { parseBrowserAddress } from "../core/url";
import styles from "./Browser.module.css";

const QUICK_URLS = ["http://localhost:3000", "http://localhost:5173", "http://localhost:8080", "http://localhost:8000"];

export function BrowserSidebarView(_props: { id: string }) {
  const tabs = useBrowserStore((s) => s.tabs);
  const activeTabId = useBrowserStore((s) => s.activeTabId);
  const recent = useBrowserStore((s) => s.recent);
  const [urlInput, setUrlInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) {
      openNewBrowserEditorTab();
      setError(null);
      return;
    }
    const parsed = parseBrowserAddress(trimmed, window.location.origin);
    if (!parsed.ok) {
      setError(tx("Enter a valid HTTP or HTTPS address"));
      return;
    }
    setError(null);
    setUrlInput("");
    openNewBrowserEditorTab(parsed.target.url);
  };

  return (
    <div className={styles.sidebarRoot}>
      <form className={styles.sidebarSearch} onSubmit={handleSubmit}>
        <input
          type="text"
          className={styles.addressInput}
          value={urlInput}
          placeholder={tx("Enter HTTP or HTTPS URL")}
          aria-label={tx("Enter HTTP or HTTPS URL")}
          spellCheck={false}
          onChange={(e) => {
            setUrlInput(e.target.value);
            if (error) setError(null);
          }}
        />
        <IconButton
          icon="plus"
          size="small"
          iconSize={14}
          aria-label={tx("New Browser Tab")}
          title={tx("New Browser Tab")}
          onClick={() => openNewBrowserEditorTab()}
        />
      </form>

      {error && (
        <div className={clsx(styles.banner, styles.bannerError)} role="alert">
          {error}
        </div>
      )}

      <div className={styles.sidebarList}>
        <div className={styles.sidebarSection}>
          <div className={styles.sidebarSectionHeader}>
            <span>{tx("Open Tabs")}</span>
            <span>{tabs.length}</span>
          </div>
          {tabs.length === 0 ? (
            <div className={styles.sidebarEmpty}>{tx("No open browser tabs")}</div>
          ) : (
            tabs.map((tab) => {
              const active = tab.id === activeTabId;
              return (
                <div
                  key={tab.id}
                  role="button"
                  tabIndex={0}
                  className={clsx(styles.sidebarItem, active && styles.sidebarItemActive)}
                  onClick={() => openBrowserEditorTab(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openBrowserEditorTab(tab.id);
                    }
                  }}
                >
                  <Icon name="web" size={14} />
                  <div className={styles.sidebarItemText}>
                    <span className={styles.sidebarItemTitle}>{tab.title}</span>
                    {(tab.url ?? tab.restoreUrl) && (
                      <span className={styles.sidebarItemSub}>{tab.url ?? tab.restoreUrl}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className={styles.tabClose}
                    aria-label={tx("Close tab")}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeBrowserEditorTab(tab.id);
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
              );
            })
          )}
        </div>

        {recent.length > 0 && (
          <div className={styles.sidebarSection}>
            <div className={styles.sidebarSectionHeader}>
              <span>{tx("Recent")}</span>
              <button type="button" className={styles.linkButton} onClick={clearRecentUrls}>
                {tx("Clear")}
              </button>
            </div>
            {recent.slice(0, 8).map((item) => (
              <div
                key={item.url}
                role="button"
                tabIndex={0}
                className={styles.sidebarItem}
                title={item.url}
                onClick={() => openNewBrowserEditorTab(item.url)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openNewBrowserEditorTab(item.url);
                  }
                }}
              >
                <Icon name="web" size={13} />
                <div className={styles.sidebarItemText}>
                  <span className={styles.sidebarItemTitle}>{item.title}</span>
                  <span className={styles.sidebarItemSub}>{item.url}</span>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className={styles.sidebarSection}>
          <div className={styles.sidebarSectionHeader}>
            <span>{tx("Local servers")}</span>
          </div>
          {QUICK_URLS.map((u) => (
            <div
              key={u}
              role="button"
              tabIndex={0}
              className={styles.sidebarItem}
              onClick={() => openNewBrowserEditorTab(u)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openNewBrowserEditorTab(u);
                }
              }}
            >
              <Icon name="web" size={13} />
              <span className={styles.sidebarItemTitle}>{u.replace(/^https?:\/\//, "")}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
