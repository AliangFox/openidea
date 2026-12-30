/**
 * Built-in browser editor tab rendered in OpenIDEA's center editor area
 * (draggable, splittable, keepAlive alongside code and Agent tabs).
 *
 * Uses `usePaneShown()` to hide its native `WebviewWindow` immediately when
 * another editor tab is selected, and throttles bounds/overlay checks with
 * `requestAnimationFrame` + direct-child portal observation (no subtree
 * style/class MutationObserver) for silky-smooth 60fps interaction.
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import clsx from "clsx";
import { call, commands, isTauri } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { Icon, IconButton, isPointerDragging, onPointerDragChange } from "@/ui";
import { usePaneShown } from "@/ui/paneShown";
import type { EditorInput } from "@/workbench/contributions";
import { BrowserNavigation } from "../core/BrowserNavigation";
import {
  clearRecentUrls,
  recordRecentUrl,
  selectBrowserTab,
  updateBrowserTab,
  useBrowserStore,
  type BrowserTab,
} from "../core/store";
import { parseBrowserAddress, type BrowserAddressFailure } from "../core/url";
import styles from "./Browser.module.css";

const QUICK_URLS = ["http://localhost:3000", "http://localhost:5173", "http://localhost:8080", "http://localhost:8000"];

function addressErrorText(reason: BrowserAddressFailure): string {
  switch (reason) {
    case "empty":
      return tx("Enter a URL to open");
    case "invalid":
      return tx("Enter a valid HTTP or HTTPS address");
    case "protocol":
      return tx("Only HTTP and HTTPS addresses are supported");
    case "credentials":
      return tx("Addresses with embedded credentials are not allowed");
    case "application-origin":
      return tx("Cannot open the IDE origin inside the built-in browser");
  }
}

function hasBlockingPortalOverlay(viewport: DOMRect | null): boolean {
  if (typeof document === "undefined") return false;
  // OpenIDEA mounts dialogs, popups, and menus as direct children of document.body (portals).
  for (const child of document.body.children) {
    if (child.id === "root") continue;
    const target = child.matches('[role="dialog"], [role="alertdialog"], [role="menu"]')
      ? child
      : child.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]');
    if (!target) continue;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (!viewport) return true;
    const overlaps =
      rect.left < viewport.right &&
      rect.right > viewport.left &&
      rect.top < viewport.bottom &&
      rect.bottom > viewport.top;
    if (overlaps) return true;
  }
  return false;
}

export function BrowserEditorTab({ input }: { input: EditorInput }) {
  const tabId = (input.data as { tabId?: string } | undefined)?.tabId ?? input.key;
  const paneShown = usePaneShown();
  const tab = useBrowserStore((s) => s.tabs.find((t) => t.id === tabId) ?? null);
  const recent = useBrowserStore((s) => s.recent);

  const viewportRef = useRef<HTMLDivElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const navRef = useRef<BrowserNavigation | null>(null);
  const attachingRef = useRef(false);
  const syncChainRef = useRef<Promise<void>>(Promise.resolve());
  const lastSyncRef = useRef<{ visible: boolean; x: number; y: number; w: number; h: number } | null>(null);
  const recentListId = useId();

  const [iframeTarget, setIframeTarget] = useState<{ revision: number; url: string } | null>(null);
  const [overlayBlocked, setOverlayBlocked] = useState(false);
  // Yield the native webview while any pointer drag (tab reorder/split, tool window, splitter) is
  // active so drop-zone overlays stay visible on top of the webpage backdrop and receive pointer events.
  const pointerDragging = useSyncExternalStore(onPointerDragChange, isPointerDragging, () => false);
  const [backdrop, setBackdrop] = useState<string | null>(null);
  const [startDraft, setStartDraft] = useState("");

  const [draftEdit, setDraftEdit] = useState<{ rev: number; value: string } | null>(null);
  const draftRev = tab?.addressRevision ?? 0;
  const draft = draftEdit && draftEdit.rev === draftRev ? draftEdit.value : (tab?.url ?? tab?.restoreUrl ?? "");

  const setDraft = useCallback(
    (value: string) => {
      setDraftEdit({ rev: draftRev, value });
    },
    [draftRev],
  );

  useEffect(() => {
    if (paneShown) selectBrowserTab(tabId);
  }, [paneShown, tabId]);

  // Lightweight direct-child portal observer (never watches subtree style/class mutations).
  useEffect(() => {
    if (!isTauri() || !paneShown || typeof MutationObserver === "undefined") return;
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const vp = viewportRef.current?.getBoundingClientRect() ?? null;
        setOverlayBlocked(hasBlockingPortalOverlay(vp));
      });
    };
    schedule();
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true });
    return () => {
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [paneShown]);

  const readBounds = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return null;
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }, []);

  // Hide this tab's webview only on unmount.
  useEffect(() => {
    if (!isTauri()) return;
    return () => {
      syncChainRef.current = syncChainRef.current.then(async () => {
        const current = useBrowserStore.getState().tabs.find((t) => t.id === tabId);
        if (current?.attached) {
          await call(commands.browserSetVisible(tabId, false)).catch(() => {});
        }
      });
    };
  }, [tabId]);

  // rAF-throttled, deduplicated bounds & visibility sync for this tab only.
  const tabAttached = tab?.attached ?? false;
  const tabUrl = tab?.url;
  const obscured = overlayBlocked || pointerDragging;
  useEffect(() => {
    if (!isTauri() || !tabAttached) return;
    lastSyncRef.current = null;
    let raf1 = 0;
    let raf2 = 0;
    const syncNow = () => {
      raf1 = 0;
      raf2 = 0;
      const bounds = readBounds();
      const shouldShow =
        paneShown && !obscured && Boolean(tabUrl) && bounds !== null && document.visibilityState !== "hidden";
      const next = {
        visible: shouldShow,
        x: bounds?.x ?? 0,
        y: bounds?.y ?? 0,
        w: bounds?.width ?? 0,
        h: bounds?.height ?? 0,
      };
      const prev = lastSyncRef.current;
      if (
        prev &&
        prev.visible === next.visible &&
        (!next.visible || (prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h))
      ) {
        return;
      }
      lastSyncRef.current = next;
      const hidingForOverlay = !next.visible && obscured && paneShown && Boolean(tabUrl);
      syncChainRef.current = syncChainRef.current.then(async () => {
        if (next.visible && bounds) {
          await call(commands.browserSetBounds(tabId, bounds)).catch(() => {});
          await call(commands.browserSetVisible(tabId, true)).catch(() => {});
          setBackdrop(null);
        } else {
          if (hidingForOverlay) {
            const shot = await call(commands.browserSnapshot(tabId)).catch(() => null);
            if (lastSyncRef.current?.visible) return;
            if (shot) setBackdrop(shot);
          } else {
            setBackdrop(null);
          }
          if (lastSyncRef.current?.visible) return;
          await call(commands.browserSetVisible(tabId, false)).catch(() => {});
        }
      });
    };
    const schedule = () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      raf1 = requestAnimationFrame(() => {
        raf1 = 0;
        raf2 = requestAnimationFrame(syncNow);
      });
    };

    schedule();
    const el = viewportRef.current;
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (el && ro) ro.observe(el);
    window.addEventListener("resize", schedule);
    document.addEventListener("visibilitychange", schedule);

    return () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      ro?.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [tabId, tabAttached, tabUrl, paneShown, obscured, readBounds]);

  const navigateTab = useCallback(
    async (currentTab: BrowserTab, rawInput: string) => {
      const parsed = parseBrowserAddress(rawInput, window.location.origin);
      if (!parsed.ok) {
        updateBrowserTab(currentTab.id, (t) => ({ ...t, addressFailure: parsed.reason, error: undefined }));
        return;
      }
      const target = parsed.target;
      recordRecentUrl(target.url, target.title);
      if (isTauri() && !currentTab.attached) {
        attachingRef.current = true;
      }
      updateBrowserTab(currentTab.id, (t) => ({
        ...t,
        url: target.url,
        title: target.title,
        loading: true,
        restoreUrl: undefined,
        addressFailure: undefined,
        error: undefined,
        addressRevision: t.addressRevision + 1,
      }));

      if (!isTauri()) {
        if (!navRef.current) navRef.current = new BrowserNavigation();
        const req = navRef.current.navigate(target);
        setIframeTarget({ revision: req.revision, url: req.target.url });
        return;
      }

      const bounds = readBounds() ?? { x: 0, y: 0, width: 600, height: 500 };
      const visible = paneShown && !obscured;
      try {
        if (currentTab.attached) {
          await call(commands.browserNavigate(currentTab.id, target.url));
          lastSyncRef.current = null;
          await call(commands.browserSetBounds(currentTab.id, bounds));
          await call(commands.browserSetVisible(currentTab.id, visible));
        } else {
          try {
            const info = await call(commands.browserOpen(currentTab.id, target.url, bounds, visible));
            lastSyncRef.current = { visible, x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height };
            updateBrowserTab(currentTab.id, (t) => ({
              ...t,
              attached: true,
              url: info.url,
              title: info.title || t.title,
              loading: info.loading,
            }));
          } finally {
            attachingRef.current = false;
          }
        }
      } catch (e) {
        updateBrowserTab(currentTab.id, (t) => ({
          ...t,
          loading: false,
          error: e instanceof Error ? e.message : String(e),
        }));
      }
    },
    [obscured, paneShown, readBounds],
  );

  // Attach webview if this tab was opened with an initial URL (e.g. from sidebar, target="_blank", or MCP).
  useEffect(() => {
    if (!tab || !tab.url || tab.attached || !isTauri() || attachingRef.current) return;
    attachingRef.current = true;
    const url = tab.url;
    const bounds = readBounds() ?? { x: 0, y: 0, width: 600, height: 500 };
    const visible = paneShown && !obscured;
    let cancelled = false;
    void call(commands.browserOpen(tabId, url, bounds, visible))
      .then((info) => {
        if (cancelled) return;
        lastSyncRef.current = { visible, x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height };
        updateBrowserTab(tabId, (t) => ({
          ...t,
          attached: true,
          url: info.url,
          title: info.title || t.title,
          loading: info.loading,
        }));
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        updateBrowserTab(tabId, (t) => ({
          ...t,
          loading: false,
          error: e instanceof Error ? e.message : String(e),
        }));
      })
      .finally(() => {
        attachingRef.current = false;
      });
    return () => {
      cancelled = true;
    };
  }, [tab, tabId, paneShown, obscured, readBounds]);

  if (!tab) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void navigateTab(tab, draft);
    addressInputRef.current?.blur();
  };

  const handleStartSubmit = (e: FormEvent) => {
    e.preventDefault();
    void navigateTab(tab, startDraft);
    setStartDraft("");
  };

  const handleBack = () => {
    if (isTauri() && tab.attached) {
      void call(commands.browserGoBack(tab.id)).catch(() => {});
      return;
    }
    const req = navRef.current?.back();
    if (req) {
      updateBrowserTab(tab.id, (t) => ({
        ...t,
        url: req.target.url,
        title: req.target.title,
        addressRevision: t.addressRevision + 1,
      }));
      setIframeTarget({ revision: req.revision, url: req.target.url });
    }
  };

  const handleForward = () => {
    if (isTauri() && tab.attached) {
      void call(commands.browserGoForward(tab.id)).catch(() => {});
      return;
    }
    const req = navRef.current?.forward();
    if (req) {
      updateBrowserTab(tab.id, (t) => ({
        ...t,
        url: req.target.url,
        title: req.target.title,
        addressRevision: t.addressRevision + 1,
      }));
      setIframeTarget({ revision: req.revision, url: req.target.url });
    }
  };

  const handleReload = () => {
    if (tab.restoreUrl && !tab.url) {
      void navigateTab(tab, tab.restoreUrl);
      return;
    }
    if (isTauri() && tab.attached) {
      void call(commands.browserReload(tab.id)).catch(() => {});
      return;
    }
    const req = navRef.current?.reload();
    if (req) setIframeTarget({ revision: req.revision, url: req.target.url });
  };

  const handleOpenExternal = () => {
    const url = tab.url ?? tab.restoreUrl;
    if (!url) return;
    if (isTauri()) {
      void call(commands.webOpen(url, null)).catch(() => {});
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  const currentUrl = tab.url ?? tab.restoreUrl;

  return (
    <div className={styles.root}>
      <div className={styles.toolbar} role="toolbar" aria-label={tx("Browser navigation")}>
        <IconButton
          icon="arrow-left"
          size="small"
          iconSize={14}
          aria-label={tx("Back")}
          title={tx("Back")}
          disabled={!tab.url}
          onClick={handleBack}
        />
        <IconButton
          icon="arrow-right"
          size="small"
          iconSize={14}
          aria-label={tx("Forward")}
          title={tx("Forward")}
          disabled={!tab.url}
          onClick={handleForward}
        />
        <IconButton
          icon="refresh"
          size="small"
          iconSize={14}
          aria-label={tx("Reload")}
          title={tx("Reload")}
          disabled={!currentUrl}
          onClick={handleReload}
        />
        <form className={styles.addressBox} onSubmit={handleSubmit}>
          <input
            ref={addressInputRef}
            type="text"
            list={recentListId}
            className={styles.addressInput}
            value={draft}
            placeholder={tx("Enter HTTP or HTTPS URL")}
            aria-label={tx("Address bar")}
            spellCheck={false}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setDraftEdit(null);
                e.currentTarget.blur();
              }
            }}
            onChange={(e) => setDraft(e.target.value)}
          />
          <datalist id={recentListId}>
            {recent.map((item) => (
              <option key={item.url} value={item.url}>
                {item.title}
              </option>
            ))}
          </datalist>
          <button type="submit" className={styles.addressGo} aria-label={tx("Go")} title={tx("Go")}>
            <Icon name="arrow-right" size={13} />
          </button>
        </form>
        <IconButton
          icon="external-link"
          size="small"
          iconSize={14}
          aria-label={tx("Open in System Browser")}
          title={tx("Open in System Browser")}
          disabled={!currentUrl}
          onClick={handleOpenExternal}
        />
        {tab.loading && <div className={styles.loadingBar} aria-hidden="true" />}
      </div>

      {tab.addressFailure && (
        <div className={clsx(styles.banner, styles.bannerError)} role="alert">
          {addressErrorText(tab.addressFailure)}
        </div>
      )}
      {tab.error && (
        <div className={clsx(styles.banner, styles.bannerError)} role="status">
          {tab.error}
        </div>
      )}

      <div className={styles.viewportWrap}>
        <div ref={viewportRef} className={styles.viewport} />
        {backdrop && <img src={backdrop} className={styles.backdrop} alt="" aria-hidden="true" />}

        {!isTauri() && tab.url && iframeTarget && (
          <iframe
            key={`${tab.id}-${iframeTarget.revision}`}
            className={styles.iframe}
            title={tab.title}
            src={iframeTarget.url}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            onLoad={() => {
              navRef.current?.frameLoaded(iframeTarget.revision);
              updateBrowserTab(tab.id, (t) => ({ ...t, loading: false }));
            }}
          />
        )}

        {!tab.url && tab.restoreUrl && (
          <div className={styles.emptyState}>
            <p className={styles.emptyTitle}>{tx("Restore previous page")}</p>
            <p className={styles.emptyHint}>{tab.restoreUrl}</p>
            <button
              type="button"
              className={styles.primaryButton}
              onClick={() => void navigateTab(tab, tab.restoreUrl!)}
            >
              {tx("Restore Page")}
            </button>
          </div>
        )}

        {!tab.url && !tab.restoreUrl && (
          <div className={styles.emptyState}>
            <p className={styles.emptyTitle}>{tx("Built-in Browser")}</p>
            <form className={styles.startSearchForm} onSubmit={handleStartSubmit}>
              <input
                type="text"
                list={recentListId}
                className={styles.startSearchInput}
                value={startDraft}
                placeholder={tx("Enter HTTP or HTTPS URL")}
                aria-label={tx("Enter HTTP or HTTPS URL")}
                spellCheck={false}
                onChange={(e) => setStartDraft(e.target.value)}
              />
              <button type="submit" className={styles.primaryButton}>
                {tx("Go")}
              </button>
            </form>

            {recent.length > 0 && (
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <span>{tx("Recent")}</span>
                  <button type="button" className={styles.linkButton} onClick={clearRecentUrls}>
                    {tx("Clear")}
                  </button>
                </div>
                <div className={styles.quickLinks}>
                  {recent.slice(0, 6).map((item) => (
                    <button
                      key={item.url}
                      type="button"
                      className={styles.quickButton}
                      title={item.url}
                      onClick={() => void navigateTab(tab, item.url)}
                    >
                      {item.title}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className={styles.section}>
              <div className={styles.sectionHeader}>
                <span>{tx("Local servers")}</span>
              </div>
              <div className={styles.quickLinks}>
                {QUICK_URLS.map((u) => (
                  <button key={u} type="button" className={styles.quickButton} onClick={() => void navigateTab(tab, u)}>
                    {u.replace(/^https?:\/\//, "")}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
