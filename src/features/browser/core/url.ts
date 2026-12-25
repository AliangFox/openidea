/** Address parsing for the built-in browser's HTTP(S) allowlist (adapted from deepseek-harness). */

/** Maximum accepted address length; bounds persisted navigation state. */
export const MAX_BROWSER_URL_LENGTH = 16 * 1024;

export type BrowserTarget =
  | { readonly kind: "https"; readonly url: string; readonly title: string }
  | { readonly kind: "http"; readonly url: string; readonly title: string };

export type BrowserAddressFailure = "empty" | "invalid" | "protocol" | "credentials" | "application-origin";

export type BrowserAddressResult =
  | { readonly ok: true; readonly target: BrowserTarget }
  | { readonly ok: false; readonly reason: BrowserAddressFailure };

const EXPLICIT_SCHEME = /^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/;
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

/**
 * Parses one address-bar value into the fixed HTTP(S) allowlist.
 * Loopback hosts without a scheme default to `http://`; other hosts default to `https://`.
 */
export function parseBrowserAddress(input: string, applicationOrigin?: string): BrowserAddressResult {
  const trimmed = input.trim();
  if (trimmed === "") return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_BROWSER_URL_LENGTH) return { ok: false, reason: "invalid" };

  const explicitScheme = EXPLICIT_SCHEME.test(trimmed);
  const candidate = explicitScheme ? trimmed : LOOPBACK_HOST.test(trimmed) ? `http://${trimmed}` : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, reason: "invalid" };
  }

  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "credentials" };
  }

  if (url.protocol === "https:" || url.protocol === "http:") {
    if (applicationOrigin !== undefined && applicationOrigin !== "null") {
      try {
        if (url.origin === new URL(applicationOrigin).origin) {
          return { ok: false, reason: "application-origin" };
        }
      } catch {
        // An unavailable application origin cannot grant access to a target.
      }
    }
    return {
      ok: true,
      target: {
        kind: url.protocol === "https:" ? "https" : "http",
        url: url.href,
        title: url.host || url.hostname,
      },
    };
  }

  return { ok: false, reason: "protocol" };
}
