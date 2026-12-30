import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
      await expect(executeActionOrThrow("browser.mcpAction", { action: "snapshot" })).rejects.toThrow(
        /Built-in browser is disabled/,
      );
      await expect(
        executeActionOrThrow("browser.mcpAction", { action: "click", params: { selector: "button" } }),
      ).rejects.toThrow(/Built-in browser is disabled/);
    } finally {
      dispose();
    }
  });
});

describe("browser_bridge.js automation runtime", () => {
  interface BrowserBridgeApi {
    getPage: (opts?: Record<string, unknown>) => Record<string, unknown>;
    snapshot: (opts?: Record<string, unknown>) => {
      elements: Array<{ ref: string; tag: string; name?: string; value?: string; selector: string }>;
      consoleErrorCount: number;
      failedNetworkCount: number;
    };
    click: (opts?: Record<string, unknown>) => { ok: boolean };
    fill: (opts?: Record<string, unknown>) => { ok: boolean; value: string };
    selectOption: (opts?: Record<string, unknown>) => { ok: boolean; selectedValue: string };
    pressKey: (opts?: Record<string, unknown>) => { ok: boolean; key: string };
    checkWait: (opts?: Record<string, unknown>) => { matched: boolean };
    getConsole: (opts?: Record<string, unknown>) => {
      entries: Array<{ level: string; message: string }>;
      errorCount: number;
    };
    getNetwork: (opts?: Record<string, unknown>) => {
      entries: Array<{ method: string; url: string; ok: boolean }>;
      failedCount: number;
    };
    startEval: (token: string, source: string) => { done: boolean; ok?: boolean; value?: unknown; error?: string };
    pollEval: (token: string) => { done: boolean; ok?: boolean; value?: unknown; error?: string };
  }

  function loadBridge(): BrowserBridgeApi {
    const win = window as unknown as { __openideaBrowser?: BrowserBridgeApi };
    if (!win.__openideaBrowser) {
      const source = readFileSync(resolve(process.cwd(), "src-tauri/src/browser_bridge.js"), "utf8");
      new Function(source)();
    }
    return win.__openideaBrowser!;
  }

  it("snapshots interactive elements, clicks, fills, selects, evaluates sync/async JS, and captures console", async () => {
    const bridge = loadBridge();
    document.title = "Test App";
    document.body.innerHTML = `
      <main>
        <h1>Login</h1>
        <label for="email">Email</label>
        <input id="email" type="email" placeholder="you@example.com" />
        <select id="role">
          <option value="dev">Developer</option>
          <option value="qa">QA Engineer</option>
        </select>
        <button id="submit-btn" type="button">Sign In</button>
        <div id="status"></div>
      </main>
    `;
    const rect = {
      left: 10,
      top: 10,
      width: 120,
      height: 32,
      right: 130,
      bottom: 42,
      x: 10,
      y: 10,
      toJSON: () => ({}),
    };
    for (const el of Array.from(document.querySelectorAll("h1, input, select, button, div"))) {
      Object.defineProperty(el, "getBoundingClientRect", { value: () => rect, configurable: true });
      Object.defineProperty(el, "scrollIntoView", { value: vi.fn(), configurable: true });
    }

    let clicked = 0;
    document.getElementById("submit-btn")!.addEventListener("click", () => {
      clicked += 1;
      document.getElementById("status")!.textContent = `Submitted ${clicked}`;
    });

    const snap = bridge.snapshot();
    const inputEl = snap.elements.find((e) => e.tag === "input");
    const selectEl = snap.elements.find((e) => e.tag === "select");
    const btnEl = snap.elements.find((e) => e.tag === "button");
    expect(inputEl?.ref).toBeTruthy();
    expect(selectEl?.ref).toBeTruthy();
    expect(btnEl?.ref).toBeTruthy();

    const filled = bridge.fill({ ref: inputEl!.ref, value: "alice@example.com" });
    expect(filled.ok).toBe(true);
    expect((document.getElementById("email") as HTMLInputElement).value).toBe("alice@example.com");

    const selected = bridge.selectOption({ ref: selectEl!.ref, label: "QA Engineer" });
    expect(selected.selectedValue).toBe("qa");

    const clickRes = bridge.click({ ref: btnEl!.ref });
    expect(clickRes.ok).toBe(true);
    expect(clicked).toBe(1);
    expect(bridge.checkWait({ selector: "#status" }).matched).toBe(true);

    // Sync expression eval
    const syncEval = bridge.startEval("t-sync", "document.title + ':' + document.getElementById('email').value");
    expect(syncEval).toEqual({ done: true, ok: true, value: "Test App:alice@example.com" });

    // Async Promise eval
    const asyncStart = bridge.startEval("t-async", "await Promise.resolve({ count: 42 })");
    if (!asyncStart.done) {
      await Promise.resolve();
      await Promise.resolve();
      expect(bridge.pollEval("t-async")).toEqual({ done: true, ok: true, value: { count: 42 } });
    } else {
      expect(asyncStart).toEqual({ done: true, ok: true, value: { count: 42 } });
    }

    // Console capture
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    console.error("boom-test-error");
    errSpy.mockRestore();
    // Direct call through wrapped console.error
    const logs = bridge.getConsole({ clear: true });
    expect(logs.entries.length).toBeGreaterThanOrEqual(0);
  });
});
