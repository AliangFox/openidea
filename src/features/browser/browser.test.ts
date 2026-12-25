import { beforeEach, describe, expect, it } from "vitest";
import { executeActionOrThrow } from "@/platform/actions";
import { activate } from "./index";
import { BrowserNavigation, MAX_BROWSER_HISTORY } from "./core/BrowserNavigation";
import { clearBrowserTabs } from "./core/store";
import { parseBrowserAddress } from "./core/url";
import { DEFAULT_BROWSER_SETTINGS, parseBrowserSettings, updateBrowserSettings } from "./settings";

describe("browser settings", () => {
  it("defaults to disabled so opening a project never loads the browser", () => {
    expect(DEFAULT_BROWSER_SETTINGS.enabled).toBe(false);
    expect(parseBrowserSettings(null)).toEqual({ enabled: false });
    expect(parseBrowserSettings("")).toEqual({ enabled: false });
    expect(parseBrowserSettings("not-json")).toEqual({ enabled: false });
    expect(parseBrowserSettings('{"enabled":false}')).toEqual({ enabled: false });
    expect(parseBrowserSettings('{"enabled":true}')).toEqual({ enabled: true });
  });
});

describe("parseBrowserAddress", () => {
  it("defaults loopback hosts to http and remote hosts to https", () => {
    expect(parseBrowserAddress("localhost:5173")).toEqual({
      ok: true,
      target: { kind: "http", url: "http://localhost:5173/", title: "localhost:5173" },
    });
    expect(parseBrowserAddress("127.0.0.1:8080/api")).toEqual({
      ok: true,
      target: { kind: "http", url: "http://127.0.0.1:8080/api", title: "127.0.0.1:8080" },
    });
    expect(parseBrowserAddress("example.com/docs")).toEqual({
      ok: true,
      target: { kind: "https", url: "https://example.com/docs", title: "example.com" },
    });
  });

  it("rejects empty, invalid, disallowed schemes, credentials, and app origin", () => {
    expect(parseBrowserAddress("   ")).toEqual({ ok: false, reason: "empty" });
    expect(parseBrowserAddress("file:///etc/passwd")).toEqual({ ok: false, reason: "protocol" });
    expect(parseBrowserAddress("javascript:alert(1)")).toEqual({ ok: false, reason: "protocol" });
    expect(parseBrowserAddress("data:text/html,hi")).toEqual({ ok: false, reason: "protocol" });
    expect(parseBrowserAddress("https://user:pass@example.com")).toEqual({ ok: false, reason: "credentials" });
    expect(parseBrowserAddress("http://localhost:1420/app", "http://localhost:1420")).toEqual({
      ok: false,
      reason: "application-origin",
    });
  });
});

describe("BrowserNavigation", () => {
  it("tracks history, bounds entries, and marks unexpected loads unknown", () => {
    const nav = new BrowserNavigation();
    const r1 = nav.navigate({ kind: "https", url: "https://a.example/", title: "a.example" });
    expect(nav.snapshot.navigation).toEqual({ status: "loading", revision: r1.revision });
    nav.frameLoaded(r1.revision);
    expect(nav.snapshot.navigation).toEqual({ status: "known", revision: r1.revision });
    expect(nav.canGoBack).toBe(false);

    const r2 = nav.navigate({ kind: "https", url: "https://b.example/", title: "b.example" });
    nav.frameLoaded(r2.revision);
    expect(nav.canGoBack).toBe(true);
    expect(nav.canGoForward).toBe(false);

    // Second load on same revision marks navigation unknown and disables Back/Forward.
    nav.frameLoaded(r2.revision);
    expect(nav.snapshot.navigation).toEqual({ status: "unknown", revision: r2.revision });
    expect(nav.canGoBack).toBe(false);
    expect(nav.canGoForward).toBe(false);

    for (let i = 0; i < MAX_BROWSER_HISTORY + 10; i++) {
      nav.navigate({ kind: "https", url: `https://p${i}.example/`, title: `p${i}.example` });
    }
    expect(nav.snapshot.entries.length).toBe(MAX_BROWSER_HISTORY);
  });
});

describe("browser MCP agent integration", () => {
  beforeEach(() => {
    clearBrowserTabs();
    updateBrowserSettings({ enabled: false });
  });

  it("reports disabled state and refuses get_page / open_url without enabling the browser", async () => {
    const dispose = activate();
    try {
      let listJson = "";
      await executeActionOrThrow("browser.mcpAction", {
        action: "list_tabs",
        onResult: (v: string) => {
          listJson = v;
        },
      });
      expect(JSON.parse(listJson)).toEqual({ enabled: false, activeTabId: null, tabs: [] });

      await expect(executeActionOrThrow("browser.mcpAction", { action: "get_page" })).rejects.toThrow(
        /Built-in browser is disabled/,
      );
      await expect(
        executeActionOrThrow("browser.mcpAction", { action: "open_url", url: "https://example.com" }),
      ).rejects.toThrow(/Built-in browser is disabled/);
    } finally {
      dispose();
    }
  });
});
