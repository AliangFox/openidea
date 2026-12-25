/**
 * Bounded, application-known history state machine used by the iframe fallback
 * (Web Server mode). Adapted from deepseek-harness `BrowserNavigation`.
 */
import type { BrowserTarget } from "./url";

export const MAX_BROWSER_HISTORY = 100;

export type IframeNavStatus =
  | { readonly status: "empty" }
  | { readonly status: "loading"; readonly revision: number }
  | { readonly status: "known"; readonly revision: number }
  | { readonly status: "unknown"; readonly revision: number };

export interface IframeNavRequest {
  readonly revision: number;
  readonly target: BrowserTarget;
}

export interface IframeNavState {
  readonly entries: readonly BrowserTarget[];
  readonly index: number;
  readonly request: IframeNavRequest | undefined;
  readonly navigation: IframeNavStatus;
}

export class BrowserNavigation {
  private value: IframeNavState;

  constructor(initial: IframeNavState = BrowserNavigation.empty()) {
    this.value = initial;
  }

  static empty(): IframeNavState {
    return { entries: [], index: -1, request: undefined, navigation: { status: "empty" } };
  }

  static current(state: IframeNavState | undefined): BrowserTarget | undefined {
    return state === undefined || state.index < 0 ? undefined : state.entries[state.index];
  }

  static canGoBack(state: IframeNavState): boolean {
    return state.navigation.status !== "unknown" && state.index > 0;
  }

  static canGoForward(state: IframeNavState): boolean {
    return state.navigation.status !== "unknown" && state.index >= 0 && state.index < state.entries.length - 1;
  }

  get snapshot(): IframeNavState {
    return this.value;
  }

  get canGoBack(): boolean {
    return BrowserNavigation.canGoBack(this.value);
  }

  get canGoForward(): boolean {
    return BrowserNavigation.canGoForward(this.value);
  }

  navigate(target: BrowserTarget): IframeNavRequest {
    const entries = [...this.value.entries.slice(0, this.value.index + 1), target];
    if (entries.length > MAX_BROWSER_HISTORY) {
      entries.splice(0, entries.length - MAX_BROWSER_HISTORY);
    }
    return this.request(target, { ...this.value, entries, index: entries.length - 1 });
  }

  back(): IframeNavRequest | undefined {
    if (!this.canGoBack) return undefined;
    const index = this.value.index - 1;
    const target = this.value.entries[index];
    return target ? this.request(target, { ...this.value, index }) : undefined;
  }

  forward(): IframeNavRequest | undefined {
    if (!this.canGoForward) return undefined;
    const index = this.value.index + 1;
    const target = this.value.entries[index];
    return target ? this.request(target, { ...this.value, index }) : undefined;
  }

  reload(): IframeNavRequest | undefined {
    const target = BrowserNavigation.current(this.value);
    return target === undefined ? undefined : this.request(target, this.value);
  }

  frameLoaded(revision: number): void {
    const navigation = this.value.navigation;
    if (navigation.status === "empty" || navigation.revision !== revision) return;
    if (navigation.status === "loading") {
      this.value = { ...this.value, navigation: { status: "known", revision } };
    } else if (navigation.status === "known") {
      this.value = { ...this.value, navigation: { status: "unknown", revision } };
    }
  }

  private request(target: BrowserTarget, basis: IframeNavState): IframeNavRequest {
    const request: IframeNavRequest = { revision: (this.value.request?.revision ?? 0) + 1, target };
    this.value = {
      ...basis,
      request,
      navigation: { status: "loading", revision: request.revision },
    };
    return request;
  }
}
