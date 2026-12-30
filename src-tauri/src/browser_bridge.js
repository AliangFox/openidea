(() => {
  if (window.__openideaBrowser) return;

  const MAX_CONSOLE = 200;
  const MAX_NETWORK = 100;
  const MAX_ARG_LEN = 4096;

  const consoleLogs = [];
  const networkLogs = [];
  const refMap = new Map();
  const evalResults = new Map();
  let consoleSeq = 0;
  let networkSeq = 0;
  let refSeq = 0;

  function safeStringify(value, maxLen = MAX_ARG_LEN) {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (typeof value === "string") return value.slice(0, maxLen);
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      return String(value);
    }
    if (value instanceof Error) {
      return (value.stack || `${value.name}: ${value.message}`).slice(0, maxLen);
    }
    if (typeof Element !== "undefined" && value instanceof Element) {
      const id = value.id ? `#${value.id}` : "";
      const cls =
        typeof value.className === "string" && value.className.trim()
          ? `.${value.className.trim().split(/\s+/).slice(0, 3).join(".")}`
          : "";
      return `<${value.tagName.toLowerCase()}${id}${cls}>`;
    }
    try {
      const seen = new WeakSet();
      const json = JSON.stringify(value, (_k, v) => {
        if (typeof v === "bigint") return String(v);
        if (v && typeof v === "object") {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      });
      return (json ?? String(value)).slice(0, maxLen);
    } catch {
      try {
        return String(value).slice(0, maxLen);
      } catch {
        return "[Unserializable]";
      }
    }
  }

  function pushConsole(level, message, extra) {
    consoleSeq += 1;
    const entry = {
      id: consoleSeq,
      timestamp: Date.now(),
      level,
      message: String(message ?? "").slice(0, MAX_ARG_LEN),
    };
    if (extra && extra.stack) entry.stack = String(extra.stack).slice(0, MAX_ARG_LEN);
    if (extra && extra.url) entry.url = String(extra.url).slice(0, 1024);
    consoleLogs.push(entry);
    if (consoleLogs.length > MAX_CONSOLE) {
      consoleLogs.splice(0, consoleLogs.length - MAX_CONSOLE);
    }
  }

  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level];
    if (typeof orig !== "function") continue;
    try {
      console[level] = function (...args) {
        try {
          const msg = args.map((a) => safeStringify(a, 1024)).join(" ");
          pushConsole(level, msg);
        } catch {
          // Never interfere with page console calls.
        }
        return orig.apply(this, args);
      };
    } catch {
      // Ignore frozen console objects.
    }
  }

  window.addEventListener(
    "error",
    (event) => {
      try {
        const err = event.error;
        pushConsole("error", event.message || (err ? safeStringify(err) : "Uncaught error"), {
          stack: err && err.stack ? err.stack : undefined,
          url: event.filename ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}` : undefined,
        });
      } catch {
        // Ignore.
      }
    },
    true,
  );

  window.addEventListener("unhandledrejection", (event) => {
    try {
      const reason = event.reason;
      pushConsole("error", `Unhandled promise rejection: ${safeStringify(reason)}`, {
        stack: reason && reason.stack ? reason.stack : undefined,
      });
    } catch {
      // Ignore.
    }
  });

  function pushNetwork(entry) {
    networkSeq += 1;
    networkLogs.push({ id: networkSeq, ...entry });
    if (networkLogs.length > MAX_NETWORK) {
      networkLogs.splice(0, networkLogs.length - MAX_NETWORK);
    }
  }

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const started = Date.now();
      const method = (
        (init && init.method) ||
        (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const url =
        typeof input === "string"
          ? input
          : typeof URL !== "undefined" && input instanceof URL
            ? input.href
            : input && typeof input.url === "string"
              ? input.url
              : String(input);
      return origFetch(input, init).then(
        (res) => {
          pushNetwork({
            timestamp: started,
            kind: "fetch",
            method,
            url: url.slice(0, 2048),
            status: res.status,
            ok: res.ok,
            durationMs: Date.now() - started,
          });
          return res;
        },
        (err) => {
          pushNetwork({
            timestamp: started,
            kind: "fetch",
            method,
            url: url.slice(0, 2048),
            status: 0,
            ok: false,
            durationMs: Date.now() - started,
            error: safeStringify(err, 512),
          });
          throw err;
        },
      );
    };
  }

  if (typeof XMLHttpRequest !== "undefined") {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__openideaXhr = {
        method: String(method || "GET").toUpperCase(),
        url: String(url || "").slice(0, 2048),
      };
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const meta = this.__openideaXhr || { method: "GET", url: "" };
      const started = Date.now();
      const onEnd = () => {
        const status = Number(this.status) || 0;
        pushNetwork({
          timestamp: started,
          kind: "xhr",
          method: meta.method,
          url: meta.url,
          status,
          ok: status >= 200 && status < 400,
          durationMs: Date.now() - started,
          error: status === 0 ? "Network error or aborted" : undefined,
        });
      };
      this.addEventListener("loadend", onEnd, { once: true });
      return origSend.apply(this, arguments);
    };
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function cssEscape(value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return String(value).replace(/([^\w-])/g, "\\$1");
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) {
      const byId = `#${cssEscape(el.id)}`;
      try {
        if (document.querySelectorAll(byId).length === 1) return byId;
      } catch {
        // Ignore invalid selector.
      }
    }
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
    if (testId) {
      const attr = el.hasAttribute("data-testid") ? "data-testid" : "data-test-id";
      const byTestId = `[${attr}="${testId.replace(/"/g, '\\"')}"]`;
      try {
        if (document.querySelectorAll(byTestId).length === 1) return byTestId;
      } catch {
        // Ignore.
      }
    }
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`#${cssEscape(cur.id)}`);
        break;
      }
      const name = cur.getAttribute("name");
      if (name && (part === "input" || part === "select" || part === "textarea" || part === "button")) {
        part += `[name="${name.replace(/"/g, '\\"')}"]`;
      } else if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          part += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(part);
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.join(" > ");
  }

  function elementLabel(el) {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim().slice(0, 200);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText || "")
        .join(" ")
        .trim();
      if (text) return text.slice(0, 200);
    }
    if (el.id && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) {
      const label = document.querySelector(`label[for="${cssEscape(el.id)}"]`);
      const labelText = label ? (label.innerText || label.textContent || "").trim() : "";
      if (labelText) return labelText.slice(0, 200);
    }
    const parentLabel = el.closest ? el.closest("label") : null;
    const parentLabelText = parentLabel ? (parentLabel.innerText || parentLabel.textContent || "").trim() : "";
    if (parentLabelText) {
      return parentLabelText.slice(0, 200);
    }
    const title = el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("alt");
    if (title && title.trim()) return title.trim().slice(0, 200);
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    return text.slice(0, 200);
  }

  function describeElement(el, ref) {
    const rect = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || undefined;
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const info = {
      tag,
      selector: buildSelector(el),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
    if (ref) info.ref = ref;
    if (role) info.role = role;
    const name = elementLabel(el);
    if (name) info.name = name;
    if (text && text !== name) info.text = text;
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const type = el.getAttribute("type");
      if (type) info.type = type;
      const placeholder = el.getAttribute("placeholder");
      if (placeholder) info.placeholder = placeholder;
      if (type === "checkbox" || type === "radio") {
        info.checked = Boolean(el.checked);
      } else if (type !== "password") {
        info.value = String(el.value ?? "").slice(0, 500);
      } else {
        info.value = el.value ? "[redacted]" : "";
      }
    }
    if (tag === "a" && el.href) info.href = el.href;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") info.disabled = true;
    return info;
  }

  function resolveTarget(opts) {
    const { ref, selector, text } = opts || {};
    if (ref) {
      const el = refMap.get(ref);
      if (!el) {
        throw new Error(`Unknown element ref '${ref}'. Call browser_snapshot first to get current refs.`);
      }
      if (!el.isConnected) {
        throw new Error(`Element ref '${ref}' is detached from the DOM. Call browser_snapshot again.`);
      }
      return { el, ref };
    }
    if (selector) {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`No element matched selector: ${selector}`);
      return { el, ref: undefined };
    }
    if (text) {
      const needle = String(text).trim().toLowerCase();
      if (!needle) throw new Error("text cannot be empty");
      const candidates = Array.from(
        document.querySelectorAll(
          'button, a[href], input[type="button"], input[type="submit"], [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], label, summary, h1, h2, h3, [tabindex]',
        ),
      ).filter(isVisible);
      let partial = null;
      for (const el of candidates) {
        const label = elementLabel(el).toLowerCase();
        if (label === needle) return { el, ref: undefined };
        if (!partial && label.includes(needle)) partial = el;
      }
      if (partial) return { el: partial, ref: undefined };
      const all = Array.from(document.querySelectorAll("body *")).filter(isVisible);
      for (const el of all) {
        if (el.children.length > 0) continue;
        const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        if (t === needle) return { el, ref: undefined };
        if (!partial && t.includes(needle)) partial = el;
      }
      if (partial) return { el: partial, ref: undefined };
      throw new Error(`No visible element found matching text: ${text}`);
    }
    throw new Error("Specify ref, selector, or text to target an element.");
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement?.prototype
        : el.tagName === "SELECT"
          ? window.HTMLSelectElement?.prototype
          : window.HTMLInputElement?.prototype;
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function errorCounts() {
    const consoleErrorCount = consoleLogs.filter((c) => c.level === "error").length;
    const failedNetworkCount = networkLogs.filter((n) => !n.ok).length;
    return { consoleErrorCount, failedNetworkCount };
  }

  const INTERACTIVE_SELECTOR = [
    "a[href]",
    "button",
    "input",
    "textarea",
    "select",
    "summary",
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[role="option"]',
    '[role="dialog"]',
    '[role="alert"]',
    '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
    "h1",
    "h2",
    "h3",
  ].join(", ");

  const api = {
    getPage(opts = {}) {
      const maxText = Math.min(Math.max(Number(opts.maxTextLength) || 65536, 256), 200000);
      const { consoleErrorCount, failedNetworkCount } = errorCounts();
      if (opts.selector) {
        const el = document.querySelector(opts.selector);
        if (!el) throw new Error(`No element matched selector: ${opts.selector}`);
        const out = {
          url: window.location.href,
          title: document.title || "",
          readyState: document.readyState,
          selector: opts.selector,
          text: (el.innerText || el.textContent || "").slice(0, maxText),
          selection: (window.getSelection?.()?.toString() || "").slice(0, 8192),
          htmlLength: el.outerHTML?.length || 0,
          consoleErrorCount,
          failedNetworkCount,
        };
        if (opts.includeHtml) out.html = (el.outerHTML || "").slice(0, 65536);
        return out;
      }
      const out = {
        url: window.location.href,
        title: document.title || "",
        readyState: document.readyState,
        text: (document.body?.innerText || "").slice(0, maxText),
        selection: (window.getSelection?.()?.toString() || "").slice(0, 8192),
        htmlLength: document.documentElement?.outerHTML?.length || 0,
        consoleErrorCount,
        failedNetworkCount,
      };
      if (opts.includeHtml) out.html = (document.documentElement?.outerHTML || "").slice(0, 65536);
      return out;
    },

    snapshot(opts = {}) {
      const maxElements = Math.min(Math.max(Number(opts.maxElements) || 150, 1), 500);
      const maxText = Math.min(Math.max(Number(opts.maxTextLength) || 16000, 256), 100000);
      const root = opts.selector ? document.querySelector(opts.selector) : document;
      if (!root) throw new Error(`No element matched selector: ${opts.selector}`);

      refMap.clear();
      refSeq = 0;

      const nodes = Array.from(root.querySelectorAll(INTERACTIVE_SELECTOR)).filter(isVisible);
      const elements = [];
      for (const el of nodes) {
        if (elements.length >= maxElements) break;
        refSeq += 1;
        const ref = `e${refSeq}`;
        refMap.set(ref, el);
        elements.push(describeElement(el, ref));
      }

      const { consoleErrorCount, failedNetworkCount } = errorCounts();
      const textSource = opts.selector && root instanceof Element ? root.innerText : document.body?.innerText;
      return {
        url: window.location.href,
        title: document.title || "",
        readyState: document.readyState,
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          scrollWidth: document.documentElement?.scrollWidth || 0,
          scrollHeight: document.documentElement?.scrollHeight || 0,
        },
        text: (textSource || "").slice(0, maxText),
        elements,
        totalElements: nodes.length,
        truncated: nodes.length > elements.length,
        consoleErrorCount,
        failedNetworkCount,
      };
    },

    click(opts = {}) {
      const { el, ref } = resolveTarget(opts);
      if (el.disabled || el.getAttribute("aria-disabled") === "true") {
        throw new Error(`Target element is disabled: ${buildSelector(el)}`);
      }
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (typeof el.focus === "function") el.focus();
      const rect = el.getBoundingClientRect();
      const clientX = Math.round(rect.left + rect.width / 2);
      const clientY = Math.round(rect.top + rect.height / 2);
      const init = { bubbles: true, cancelable: true, clientX, clientY, button: 0 };
      if (typeof PointerEvent !== "undefined") {
        el.dispatchEvent(new PointerEvent("pointerdown", init));
      }
      el.dispatchEvent(new MouseEvent("mousedown", init));
      if (typeof PointerEvent !== "undefined") {
        el.dispatchEvent(new PointerEvent("pointerup", init));
      }
      el.dispatchEvent(new MouseEvent("mouseup", init));
      if (typeof el.click === "function") {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent("click", init));
      }
      if (opts.doubleClick) {
        el.dispatchEvent(new MouseEvent("dblclick", init));
      }
      return {
        ok: true,
        target: describeElement(el, ref),
        url: window.location.href,
        title: document.title || "",
      };
    },

    fill(opts = {}) {
      const { el, ref } = resolveTarget(opts);
      if (el.disabled || el.readOnly) {
        throw new Error(`Target element is disabled or read-only: ${buildSelector(el)}`);
      }
      const value = String(opts.value ?? "");
      const clear = opts.clear !== false;
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (typeof el.focus === "function") el.focus();

      let nextValue = value;
      if (el.isContentEditable) {
        nextValue = clear ? value : (el.textContent || "") + value;
        el.textContent = nextValue;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
      } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        nextValue = clear ? value : String(el.value || "") + value;
        setNativeValue(el, nextValue);
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        throw new Error(`Element <${el.tagName.toLowerCase()}> is not fillable.`);
      }

      if (opts.submit) {
        const keyInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
        const notCancelled = el.dispatchEvent(new KeyboardEvent("keydown", keyInit));
        el.dispatchEvent(new KeyboardEvent("keyup", keyInit));
        if (notCancelled && el.form) {
          if (typeof el.form.requestSubmit === "function") {
            el.form.requestSubmit();
          } else {
            el.form.submit();
          }
        }
      }

      return {
        ok: true,
        target: describeElement(el, ref),
        value: el.getAttribute("type") === "password" ? "[redacted]" : nextValue,
      };
    },

    selectOption(opts = {}) {
      const { el, ref } = resolveTarget(opts);
      if (el.tagName !== "SELECT") {
        throw new Error(`Element <${el.tagName.toLowerCase()}> is not a <select> element.`);
      }
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      el.focus();
      const options = Array.from(el.options);
      let chosen = null;
      if (opts.value !== undefined && opts.value !== null) {
        chosen = options.find((o) => o.value === String(opts.value));
      } else if (opts.label !== undefined && opts.label !== null) {
        chosen = options.find((o) => o.label === String(opts.label) || o.text.trim() === String(opts.label));
      } else if (typeof opts.index === "number") {
        chosen = options[opts.index] || null;
      } else {
        throw new Error("Specify value, label, or index to select an option.");
      }
      if (!chosen) {
        throw new Error("No matching <option> found in <select>.");
      }
      setNativeValue(el, chosen.value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        ok: true,
        target: describeElement(el, ref),
        selectedValue: chosen.value,
        selectedLabel: chosen.label || chosen.text,
      };
    },

    pressKey(opts = {}) {
      const key = String(opts.key || "");
      if (!key) throw new Error("key cannot be empty");
      let el = document.activeElement || document.body || document.documentElement;
      let ref;
      if (opts.ref || opts.selector || opts.text) {
        const resolved = resolveTarget(opts);
        el = resolved.el;
        ref = resolved.ref;
        if (typeof el.focus === "function") el.focus();
      }
      const init = {
        key,
        code: key.length === 1 && /[a-zA-Z]/.test(key) ? `Key${key.toUpperCase()}` : key,
        ctrlKey: Boolean(opts.ctrl),
        altKey: Boolean(opts.alt),
        shiftKey: Boolean(opts.shift),
        metaKey: Boolean(opts.meta),
        bubbles: true,
        cancelable: true,
      };
      const notCancelled = el.dispatchEvent(new KeyboardEvent("keydown", init));
      if (key.length === 1 || key === "Enter") {
        el.dispatchEvent(new KeyboardEvent("keypress", init));
      }
      el.dispatchEvent(new KeyboardEvent("keyup", init));
      if (key === "Enter" && notCancelled && el.tagName === "INPUT" && el.form) {
        if (typeof el.form.requestSubmit === "function") {
          el.form.requestSubmit();
        } else {
          el.form.submit();
        }
      }
      return {
        ok: true,
        key,
        target: el && el.nodeType === 1 ? describeElement(el, ref) : undefined,
        url: window.location.href,
      };
    },

    hover(opts = {}) {
      const { el, ref } = resolveTarget(opts);
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rect = el.getBoundingClientRect();
      const clientX = Math.round(rect.left + rect.width / 2);
      const clientY = Math.round(rect.top + rect.height / 2);
      const init = { bubbles: true, cancelable: true, clientX, clientY };
      if (typeof PointerEvent !== "undefined") {
        el.dispatchEvent(new PointerEvent("pointerover", init));
        el.dispatchEvent(new PointerEvent("pointerenter", { ...init, bubbles: false }));
      }
      el.dispatchEvent(new MouseEvent("mouseover", init));
      el.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false }));
      el.dispatchEvent(new MouseEvent("mousemove", init));
      return { ok: true, target: describeElement(el, ref) };
    },

    scroll(opts = {}) {
      const hasCoords = opts.x !== undefined || opts.y !== undefined;
      const hasDelta = opts.deltaX !== undefined || opts.deltaY !== undefined;
      if (opts.ref || opts.selector || opts.text) {
        const { el, ref } = resolveTarget(opts);
        if (hasCoords) {
          el.scrollTo({
            left: Number(opts.x ?? el.scrollLeft),
            top: Number(opts.y ?? el.scrollTop),
            behavior: "instant",
          });
        } else if (hasDelta) {
          el.scrollBy({ left: Number(opts.deltaX ?? 0), top: Number(opts.deltaY ?? 0), behavior: "instant" });
        } else {
          el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        }
        return {
          ok: true,
          target: describeElement(el, ref),
          scrollX: Math.round(el.scrollLeft),
          scrollY: Math.round(el.scrollTop),
        };
      }
      if (hasCoords) {
        window.scrollTo({
          left: Number(opts.x ?? window.scrollX),
          top: Number(opts.y ?? window.scrollY),
          behavior: "instant",
        });
      } else {
        window.scrollBy({ left: Number(opts.deltaX ?? 0), top: Number(opts.deltaY ?? 400), behavior: "instant" });
      }
      return {
        ok: true,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollWidth: document.documentElement?.scrollWidth || 0,
        scrollHeight: document.documentElement?.scrollHeight || 0,
      };
    },

    checkWait(opts = {}) {
      const gone = Boolean(opts.gone);
      if (opts.urlContains) {
        const has = window.location.href.includes(String(opts.urlContains));
        const matched = gone ? !has : has;
        return { matched, url: window.location.href, title: document.title || "", readyState: document.readyState };
      }
      if (opts.selector) {
        const el = document.querySelector(opts.selector);
        const visible = Boolean(el && isVisible(el));
        const matched = gone ? !visible : visible;
        return { matched, url: window.location.href, title: document.title || "", readyState: document.readyState };
      }
      if (opts.text) {
        const bodyText = document.body?.innerText || "";
        const has = bodyText.includes(String(opts.text));
        const matched = gone ? !has : has;
        return { matched, url: window.location.href, title: document.title || "", readyState: document.readyState };
      }
      const matched = document.readyState === "complete";
      return { matched, url: window.location.href, title: document.title || "", readyState: document.readyState };
    },

    getConsole(opts = {}) {
      const level = opts.level ? String(opts.level).toLowerCase() : null;
      const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), MAX_CONSOLE);
      let entries = level ? consoleLogs.filter((c) => c.level === level) : consoleLogs.slice();
      const total = entries.length;
      const errorCount = consoleLogs.filter((c) => c.level === "error").length;
      if (entries.length > limit) entries = entries.slice(entries.length - limit);
      if (opts.clear) consoleLogs.length = 0;
      return { url: window.location.href, entries, total, errorCount };
    },

    getNetwork(opts = {}) {
      const failedOnly = Boolean(opts.failedOnly);
      const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), MAX_NETWORK);
      let entries = failedOnly ? networkLogs.filter((n) => !n.ok) : networkLogs.slice();
      const total = entries.length;
      const failedCount = networkLogs.filter((n) => !n.ok).length;
      if (entries.length > limit) entries = entries.slice(entries.length - limit);
      if (opts.clear) networkLogs.length = 0;
      return { url: window.location.href, entries, total, failedCount };
    },

    startEval(token, source) {
      const toJsonValue = (v) => {
        if (v === undefined || v === null) return null;
        if (typeof v === "string") return v.slice(0, 100000);
        if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
        if (typeof v === "boolean") return v;
        if (typeof v === "bigint") return String(v);
        if (v instanceof Error || (typeof Element !== "undefined" && v instanceof Element)) {
          return safeStringify(v, 4096);
        }
        try {
          const seen = new WeakSet();
          const encoded = JSON.stringify(v, (_k, val) => {
            if (typeof val === "bigint") return String(val);
            if (val instanceof Error) return safeStringify(val, 2048);
            if (typeof Element !== "undefined" && val instanceof Element) return safeStringify(val, 512);
            if (val && typeof val === "object") {
              if (seen.has(val)) return "[Circular]";
              seen.add(val);
            }
            return val;
          });
          if (!encoded) return null;
          if (encoded.length > 100000) return encoded.slice(0, 100000);
          return JSON.parse(encoded);
        } catch {
          return safeStringify(v, 4096);
        }
      };

      let fn;
      try {
        // Prefer evaluating as a synchronous expression first (fast path, 0 polling).
        fn = new Function(`return (${source}\n)`);
      } catch {
        try {
          fn = new Function(`return (async () => (${source}\n))()`);
        } catch {
          fn = new Function(`return (async () => {\n${source}\n})()`);
        }
      }
      let settled = null;
      const record = (ok, payload) => {
        const res = ok ? { done: true, ok: true, value: payload } : { done: true, ok: false, error: payload };
        settled = res;
        evalResults.set(token, res);
      };
      try {
        const out = fn();
        if (out && typeof out.then === "function") {
          out.then(
            (v) => record(true, toJsonValue(v)),
            (e) => record(false, safeStringify(e, 4096)),
          );
          if (settled) {
            evalResults.delete(token);
            return settled;
          }
          return { done: false, token };
        }
        return { done: true, ok: true, value: toJsonValue(out) };
      } catch (e) {
        return { done: true, ok: false, error: safeStringify(e, 4096) };
      }
    },

    pollEval(token) {
      if (!evalResults.has(token)) return { done: false };
      const res = evalResults.get(token);
      evalResults.delete(token);
      return res;
    },
  };

  Object.defineProperty(window, "__openideaBrowser", {
    value: api,
    configurable: false,
    enumerable: false,
    writable: false,
  });
})();
