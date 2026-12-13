// https://html.spec.whatwg.org/#the-window-object
//
// The Window: document, interface objects (installed once on Window.prototype, see
// interfaces.ts), location/history/navigator/screen/storage (created lazily on first access),
// animation-frame and idle callbacks and other async work built on the *host's* timers (looked
// up at call time, so Vitest/Jest fake timers control them), matchMedia, getComputedStyle (css
// area via windowHooks), and assorted no-op browser chrome.
//
// Window creation must stay well under 1 ms: no per-window classes or closures, every
// subsystem lazy. See installGlobals (globals.ts) for how a window becomes the test global.

import { EventTarget } from "../events/EventTarget.ts";
import { argumentsRequired, defineHidden } from "../webidl-runtime.ts";
import { Event } from "../events/Event.ts";
import { Document } from "../nodes/Document.ts";
import { DocumentType } from "../nodes/DocumentType.ts";
import type { Element } from "../nodes/Element.ts";
import type { CSSStyleDeclaration } from "../css/CSSStyleDeclaration.ts";
import { parseDocument } from "../parser/index.ts";
import { setCurrentWindow, currentWindowOrNull } from "./current.ts";
import { ensureInterfaces, eventInterface, type InterfaceMap } from "./interfaces.ts";
import { DOMStringList } from "./DOMStringList.ts";
import { AbortSignal } from "./abort.ts";
import { windowHooks } from "./hooks.ts";
import { Location } from "./Location.ts";
import { History } from "./History.ts";
import { Navigator } from "./Navigator.ts";
import { Screen, VisualViewport } from "./Screen.ts";
import { External, external } from "./External.ts";
import { type StorageShed, type Storage, StoragePeer, createLocalStorage, createSessionStorage } from "./Storage.ts";
import { MediaQueryList, reportMediaQueryChanges } from "./media.ts";
import { CookieJar } from "./cookies.ts";
import { installEventHandlers } from "../events/handlers.ts";
import { getCurrentEvent } from "../events/dispatch.ts";
import { reportException } from "../events/report.ts";
import "./document.ts";
import { setNestedWindowFactory } from "./browsing-context.ts";
import { windowOrigin } from "./origin.ts";
import { type TimerList, clearTimers, startTimer } from "./timers.ts";
import { clockSkipping, userAgentTimers } from "./clock.ts";
import { type CompatOption, type CompatProfile, compatExposes, resolveCompat } from "./compat.ts";
import { type LayoutMode, enableLayout } from "../css/layout-mode.ts";
import { COMPUTED_STYLE_PSEUDO, notImplementedActive, reportNotImplemented, stubbedMethod } from "./not-implemented.ts";
import {
  $aboutBase,
  $childWindows,
  $closed,
  $cookieJar,
  $customElements,
  $devicePixelRatio,
  $frameCallbacks,
  $frameElement,
  $frameId,
  $frameTask,
  $frameTime,
  $globalObject,
  $history,
  $host,
  $idleCallbacks,
  $idleId,
  $impl,
  $innerHeight,
  $innerWidth,
  $localStorage,
  $location,
  $mediaQueryLists,
  $navigator,
  $options,
  $parentWindow,
  $runningFrame,
  $screen,
  $scrollX,
  $scrollY,
  $sessionStorage,
  $shed,
  $tasks,
  $timers,
  $url,
  $visualViewport,
} from "../keys.ts";

export interface WindowOptions {
  /** Document URL. Default "http://localhost/". */
  url?: string;
  /** Initial document markup. Default: an empty html/head/body document. */
  html?: string;
  /** Viewport size (innerWidth/innerHeight). Default 1024×768. */
  width?: number;
  height?: number;
  /** Screen size. Defaults to the viewport size. */
  screenWidth?: number;
  screenHeight?: number;
  devicePixelRatio?: number;
  /** navigator.userAgent */
  userAgent?: string;
  /** navigator.platform. Default "" (jsdom), whatever the host OS (docs/deviations.md). */
  platform?: string;
  /** navigator.languages (first one is navigator.language). Default ["en-US", "en"]. */
  languages?: readonly string[];
  /** document.referrer */
  referrer?: string;
  /** Media feature overrides for matchMedia() and @media rules, e.g. { "prefers-color-scheme": "dark" }. */
  mediaFeatures?: Record<string, string | number>;
  /**
   * How getComputedStyle serializes colors: "specified" (default) keeps the author's text like
   * jsdom does; "rgb" resolves to rgb()/rgba() as browsers do (docs/deviations.md). Process-wide
   * (one current window): every createWindow applies its value.
   */
  cssComputedColors?: "specified" | "rgb";
  /**
   * Which APIs beyond jsdom's the window exposes once installed as the global (installGlobals):
   * "jsdom-26" (jest-environment-jsdom 30), "jsdom" (default: the latest jsdom; "jsdom-30" is its
   * earlier name) or "modern" (everything). See window/compat.ts and docs/deviations.md.
   */
  compat?: CompatOption;
  /**
   * Expose `window.visualViewport`. Defaults to the `compat` profile (only "modern"): without
   * layout its numbers mislead positioning libraries (Floating UI), which fall back to the
   * document element when it is absent (docs/deviations.md).
   */
  visualViewport?: boolean;
  /** Share localStorage (and `storage` events) with another window, like two same-origin tabs. */
  shareStorageWith?: Window;
  /**
   * `validationMessage` text for built-in constraint failures: "jsdom" (default) returns
   * jsdom's generic "Constraints not satisfied"; "browser" returns Chromium-like per-constraint
   * messages (docs/deviations.md). Custom validity messages are never affected.
   */
  validationMessages?: "jsdom" | "browser";
  /**
   * Geometry model: "none" (default, every profile) returns zeros from getBoundingClientRect,
   * offset*, client* and scroll* like jsdom; "lite" computes a deliberately simple box model
   * (block stacking, simple flex, absolute/fixed positioning, overflow scrolling) on the first
   * geometry read after a DOM/style change, and ResizeObserver delivers observations. An
   * approximation for virtualizers and positioning libraries, not a browser: docs/layout.md.
   */
  layout?: LayoutMode;
}

/** @internal Resolved, per-window constant options. */
export interface ResolvedWindowOptions {
  userAgent: string;
  platform: string;
  languages: readonly string[];
  referrer: string;
  screenWidth: number;
  screenHeight: number;
  mediaFeatures: Record<string, string | number> | undefined;
  /** html/forms/validation.ts reads this. */
  validationMessages: "jsdom" | "browser";
  /** window/globals.ts reads this at installation. */
  compat: CompatProfile;
  /** css/layout.ts reads this (docs/layout.md). */
  layout: LayoutMode;
}

// Host-independent defaults, so a suite behaves the same on a developer's Mac and on Linux CI.
// jsdom: NavigatorID#platform is always "" (lib/jsdom/living/navigator/NavigatorID-impl.js), and
// its userAgent is `Mozilla/5.0 (${process.platform}) AppleWebKit/537.36 (KHTML, like Gecko)
// jsdom/x`; ours is that string as jsdom produces it on Linux CI, pinned (docs/deviations.md).
// https://html.spec.whatwg.org/#dom-navigator-platform (implementation-defined).
const DEFAULT_PLATFORM = "";
const DEFAULT_USER_AGENT = "Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) ctrl-dom/0.0.0";
const DEFAULT_LANGUAGES: readonly string[] = Object.freeze(["en-US", "en"]);

/** @internal A nested browsing context (an <iframe>'s), see window/browsing-context.ts. */
export interface NestedBrowsingContext {
  parent: Window;
  frameElement: Element;
  /** srcdoc markup, or null for the initial about:blank document. */
  srcdoc: string | null;
}

/** A host timer tracked so that closing the window cancels it. */
interface PendingTask {
  handle: unknown;
  clear: (handle: never) => void;
  /** The setTimeout it was scheduled with (a fake clock's, possibly since uninstalled). */
  scheduledWith: unknown;
}

/** A setTimeout/clearTimeout pair window tasks are scheduled on (a host global, userAgentTimers). */
interface TaskTimers {
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(handle: never): void;
}

interface IdleDeadline {
  readonly didTimeout: boolean;
  timeRemaining(): number;
}

type FrameRequestCallback = (time: number) => void;

let prototypeReady = false;

/**
 * @internal Host global → the window installed on it (globals.ts installGlobals). Under the test
 * environments the global code sees as `window` is the host global, not a Window instance.
 */
export const installedWindows = new WeakMap<object, Window>();

/**
 * The window an operation acts on. WebIDL operations on a global accept the global object itself
 * as `this`, and undefined/null mean the current realm's global
 * (https://webidl.spec.whatwg.org/#dfn-create-operation-function step 2.1). So
 * `iframe.contentWindow.requestAnimationFrame.bind(window)` (rrweb) and `const { setTimeout } =
 * window` work. Normal path: one monomorphic symbol load.
 */
function receiver(self: Window | null | undefined, operation: string): Window {
  return self != null && self[$closed] !== undefined ? self : otherReceiver(self, operation);
}

function otherReceiver(self: unknown, operation: string): Window {
  const window =
    self == null
      ? currentWindowOrNull()
      : typeof self === "object" || typeof self === "function"
        ? installedWindows.get(self)
        : undefined;
  if (window == null) throw new TypeError(`Failed to execute '${operation}' on 'Window': Illegal invocation`);
  return window;
}

/** Window's internal fields, in declaration order (see the constructor). */
const WINDOW_FIELDS: readonly symbol[] = [
  $options,
  $url,
  $location,
  $history,
  $navigator,
  $screen,
  $visualViewport,
  $localStorage,
  $sessionStorage,
  $shed,
  $customElements,
  $cookieJar,
  $mediaQueryLists,
  $tasks,
  $timers,
  $frameCallbacks,
  $runningFrame,
  $frameTask,
  $frameTime,
  $frameId,
  $idleCallbacks,
  $idleId,
  $innerWidth,
  $innerHeight,
  $devicePixelRatio,
  $scrollX,
  $scrollY,
  $closed,
  $host,
  $parentWindow,
  $frameElement,
  $globalObject,
  $childWindows,
];

export class Window extends EventTarget {
  // `declare`d: the constructor assigns them (a class field would define each as `undefined` first).
  declare document: Document;
  declare name: string;
  declare status: string;
  declare opener: Window | null;
  /** @internal */
  declare [$options]: ResolvedWindowOptions;
  /** @internal The document's URL (https://dom.spec.whatwg.org/#concept-document-url) as a parsed URL. */
  declare [$url]: URL;
  declare [$location]: Location | null;
  declare [$history]: History | null;
  declare [$navigator]: Navigator | null;
  declare [$screen]: Screen | null;
  declare [$visualViewport]: VisualViewport | null;
  /** Present only for windows created with `visualViewport: true` (an own accessor). */
  declare readonly visualViewport?: VisualViewport;
  declare [$localStorage]: Storage | null;
  declare [$sessionStorage]: Storage | null;
  declare [$shed]: StoragePeer | null;
  declare [$customElements]: unknown;
  declare [$cookieJar]: CookieJar | null;
  /** MediaQueryLists with change listeners (https://drafts.csswg.org/cssom-view/#evaluate-media-queries-and-report-changes). */
  declare [$mediaQueryLists]: Set<MediaQueryList> | null;
  declare [$tasks]: Set<PendingTask> | null;
  /** Host timers created through setTimeout/setInterval of this window or its installed global (window/timers.ts). */
  declare [$timers]: TimerList | null;
  /** https://html.spec.whatwg.org/#list-of-animation-frame-callbacks */
  declare [$frameCallbacks]: Map<number, FrameRequestCallback> | null;
  declare [$runningFrame]: Map<number, FrameRequestCallback> | null;
  declare [$frameTask]: PendingTask | null;
  /** performance.now() of the last frame (-1 before the first). */
  declare [$frameTime]: number;
  declare [$frameId]: number;
  declare [$idleCallbacks]: Map<number, PendingTask> | null;
  declare [$idleId]: number;
  declare [$innerWidth]: number;
  declare [$innerHeight]: number;
  declare [$devicePixelRatio]: number;
  declare [$scrollX]: number;
  declare [$scrollY]: number;
  declare [$closed]: boolean;
  /**
   * @internal The global whose timers/performance the window uses: the Node global by default,
   * the global it is installed on otherwise (a Jest vm context), so fake timers installed on
   * that global control animation frames and window tasks.
   */
  declare [$host]: typeof globalThis;
  /** @internal Parent window of a nested browsing context (iframe), else null. */
  declare [$parentWindow]: Window | null;
  /** @internal The <iframe> hosting this window, else null. */
  declare [$frameElement]: Element | null;
  /** @internal The host global this window is installed on (installGlobals), else null: what WindowProxy references to it return. */
  declare [$globalObject]: Window | null;
  /** @internal Nested windows of connected iframes in this window's document (created lazily). */
  declare [$childWindows]: Set<Window> | null;

  constructor(options: WindowOptions = {}, nested?: NestedBrowsingContext) {
    super();
    // The internal fields are `declare`d and created here, non-enumerable from the start, in
    // declaration order (where class syntax used to create them as enumerable `undefined`): far
    // cheaper than reconfiguring each one in hideInternals below, which now only catches keys
    // added later during construction. Each starts null; the ones that start otherwise are set
    // below.
    for (let i = 0; i < WINDOW_FIELDS.length; i++) defineHidden(this, WINDOW_FIELDS[i], null);
    if (!prototypeReady) preparePrototype();
    const url = new URL(options.url ?? "http://localhost/");
    const doc = Document._createHTML(this, url.href);
    this.document = doc;
    this.name = "";
    this.status = "";
    this.opener = null;
    const width = options.width ?? 1024;
    const height = options.height ?? 768;
    this[$options] = {
      userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
      platform: options.platform ?? DEFAULT_PLATFORM,
      languages: options.languages ?? DEFAULT_LANGUAGES,
      referrer: options.referrer ?? "",
      screenWidth: options.screenWidth ?? width,
      screenHeight: options.screenHeight ?? height,
      mediaFeatures: options.mediaFeatures,
      validationMessages: options.validationMessages === "browser" ? "browser" : "jsdom",
      compat: resolveCompat(options.compat),
      layout: options.layout === "lite" ? "lite" : "none",
    };
    if (options.layout === "lite") enableLayout();
    this[$url] = url;
    // Join eagerly so storage events reach tabs and frames before their first storage access.
    const storageParent = nested?.parent ?? options.shareStorageWith;
    if (storageParent !== undefined) this[$shed] = new StoragePeer(this, storageParent._storageShed);
    this[$frameTime] = -1;
    this[$frameId] = 0;
    this[$idleId] = 0;
    this[$innerWidth] = width;
    this[$innerHeight] = height;
    this[$devicePixelRatio] = options.devicePixelRatio ?? 1;
    this[$scrollX] = 0;
    this[$scrollY] = 0;
    this[$closed] = false;
    this[$host] = globalThis;
    if (options.visualViewport ?? compatExposes(this[$options].compat, "visualViewport")) {
      Object.defineProperty(this, "visualViewport", {
        get: visualViewportGetter,
        enumerable: true,
        configurable: true,
      });
    }
    if (nested !== undefined) {
      // A nested browsing context never becomes the current window, uses its parent's host
      // timers and starts with about:blank (no doctype) or its srcdoc document.
      this[$parentWindow] = nested.parent;
      this[$frameElement] = nested.frameElement;
      this[$host] = nested.parent[$host];
      (nested.parent[$childWindows] ??= new Set()).add(this);
      if (nested.srcdoc !== null) {
        parseDocument(nested.srcdoc, doc);
      } else {
        const html = doc.createElement("html");
        html.appendChild(doc.createElement("head"));
        html.appendChild(doc.createElement("body"));
        doc.appendChild(html);
      }
      return;
    }
    windowHooks.setComputedColorMode?.(options.cssComputedColors ?? "specified");
    setCurrentWindow(this);
    if (options.html !== undefined) {
      parseDocument(options.html, doc);
    } else {
      doc.appendChild(new DocumentType(doc, "html", "", ""));
      const html = doc.createElement("html");
      html.appendChild(doc.createElement("head"));
      html.appendChild(doc.createElement("body"));
      doc.appendChild(html);
    }
  }

  // --- WindowProxy self references (https://html.spec.whatwg.org/#dom-window) ---------------

  get window(): Window {
    return this;
  }
  get self(): Window {
    return this;
  }
  get frames(): Window {
    return this;
  }
  /** https://html.spec.whatwg.org/#dom-parent — a top-level traversable is its own parent. */
  get parent(): Window {
    const p = this[$parentWindow];
    return p === null ? this : (p[$globalObject] ?? p);
  }
  get top(): Window {
    let w = this[$parentWindow];
    if (w === null) return this;
    while (w[$parentWindow] !== null) w = w[$parentWindow];
    return w[$globalObject] ?? w;
  }
  get length(): number {
    return 0;
  }
  get frameElement(): Element | null {
    return this[$frameElement];
  }
  get closed(): boolean {
    return this[$closed];
  }

  /** https://html.spec.whatwg.org/#dom-origin */
  get origin(): string {
    return windowOrigin(this);
  }

  /** https://html.spec.whatwg.org/#dom-issecurecontext (https://w3c.github.io/webappsec-secure-contexts/#is-origin-trustworthy) */
  get isSecureContext(): boolean {
    const { protocol, hostname } = this[$url];
    // https://w3c.github.io/webappsec-secure-contexts/#is-origin-trustworthy steps 3-6: secure
    // schemes and file, the loopback ranges 127.0.0.0/8 and ::1/128, and localhost names.
    if (protocol === "https:" || protocol === "wss:" || protocol === "file:") return true;
    return (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      /^127\.\d+\.\d+\.\d+$/.test(hostname) ||
      hostname === "[::1]"
    );
  }

  get crossOriginIsolated(): boolean {
    return false;
  }

  /** https://dom.spec.whatwg.org/#dom-window-event */
  get event(): Event | undefined {
    return getCurrentEvent();
  }
  /** [Replaceable] (https://webidl.spec.whatwg.org/#Replaceable): assigning shadows the accessor with an own data property. */
  set event(value: unknown) {
    Object.defineProperty(this, "event", { value, writable: true, enumerable: true, configurable: true });
  }

  // --- lazily created subsystems ------------------------------------------------------------

  /** https://html.spec.whatwg.org/#dom-location */
  get location(): Location {
    return (this[$location] ??= new Location(this));
  }
  set location(value: string) {
    this.location.href = value;
  }

  /** https://html.spec.whatwg.org/#dom-history */
  get history(): History {
    return (this[$history] ??= new History(this));
  }

  /** https://html.spec.whatwg.org/#dom-navigator */
  get navigator(): Navigator {
    return (this[$navigator] ??= new Navigator(this));
  }
  get clientInformation(): Navigator {
    return this.navigator;
  }

  /** https://html.spec.whatwg.org/#dom-external ([SameObject, Replaceable]) */
  get external(): External {
    return external;
  }
  set external(value: unknown) {
    Object.defineProperty(this, "external", { value, writable: true, enumerable: true, configurable: true });
  }

  /** https://drafts.csswg.org/cssom-view/#dom-window-screen */
  get screen(): Screen {
    return (this[$screen] ??= new Screen(this));
  }

  /** https://html.spec.whatwg.org/#dom-localstorage */
  get localStorage(): Storage {
    return (this[$localStorage] ??= createLocalStorage(this));
  }

  /** https://html.spec.whatwg.org/#dom-sessionstorage */
  get sessionStorage(): Storage {
    return (this[$sessionStorage] ??= createSessionStorage(this));
  }

  /** https://html.spec.whatwg.org/#dom-window-customelements (html-elements registers the factory). */
  get customElements(): unknown {
    return (this[$customElements] ??= windowHooks.createCustomElementRegistry!(this));
  }

  /** @internal */
  get _storageShed(): StorageShed {
    return (this[$shed] ??= new StoragePeer(this)).shed;
  }

  /** @internal */
  get _cookieStore(): CookieJar {
    return (this[$cookieJar] ??= new CookieJar());
  }

  // --- viewport (https://drafts.csswg.org/cssom-view/#extensions-to-the-window-interface) ----
  // These are [Replaceable]; assigning a new viewport size re-evaluates media queries so
  // MediaQueryList change listeners fire (tests resize by assigning innerWidth).

  get innerWidth(): number {
    return this[$innerWidth];
  }
  set innerWidth(value: number) {
    this[$innerWidth] = value;
    if (this[$mediaQueryLists]?.size) reportMediaQueryChanges(this);
  }
  get innerHeight(): number {
    return this[$innerHeight];
  }
  set innerHeight(value: number) {
    this[$innerHeight] = value;
    if (this[$mediaQueryLists]?.size) reportMediaQueryChanges(this);
  }
  get outerWidth(): number {
    return this[$innerWidth];
  }
  get outerHeight(): number {
    return this[$innerHeight];
  }
  get devicePixelRatio(): number {
    return this[$devicePixelRatio];
  }
  set devicePixelRatio(value: number) {
    this[$devicePixelRatio] = value;
    if (this[$mediaQueryLists]?.size) reportMediaQueryChanges(this);
  }
  get screenX(): number {
    return 0;
  }
  get screenY(): number {
    return 0;
  }
  get screenLeft(): number {
    return 0;
  }
  get screenTop(): number {
    return 0;
  }
  get scrollX(): number {
    return this[$scrollX];
  }
  set scrollX(value: number) {
    this[$scrollX] = value;
  }
  get scrollY(): number {
    return this[$scrollY];
  }
  set scrollY(value: number) {
    this[$scrollY] = value;
  }
  get pageXOffset(): number {
    return this[$scrollX];
  }
  set pageXOffset(value: number) {
    this[$scrollX] = value;
  }
  get pageYOffset(): number {
    return this[$scrollY];
  }
  set pageYOffset(value: number) {
    this[$scrollY] = value;
  }

  /** https://drafts.csswg.org/cssom-view/#dom-window-scroll — no layout: just records the position. */
  scroll(x?: number | { left?: number; top?: number; behavior?: string }, y?: number): void {
    scrollWindow(stubbedCall(this, "scroll"), x, y);
  }

  scrollTo(x?: number | { left?: number; top?: number; behavior?: string }, y?: number): void {
    scrollWindow(stubbedCall(this, "scrollTo"), x, y);
  }

  /** https://drafts.csswg.org/cssom-view/#dom-window-scrollby */
  scrollBy(x?: number | { left?: number; top?: number; behavior?: string }, y?: number): void {
    const self = stubbedCall(this, "scrollBy");
    if (typeof x === "object" && x !== null) {
      scrollWindow(self, { left: self[$scrollX] + (Number(x.left) || 0), top: self[$scrollY] + (Number(x.top) || 0) });
    } else {
      scrollWindow(self, self[$scrollX] + (Number(x) || 0), self[$scrollY] + (Number(y) || 0));
    }
  }

  /**
   * Test convenience (browsers ignore resizeTo for non-popup windows, see docs/deviations.md):
   * set the viewport size, report media query changes and fire `resize`.
   */
  resizeTo(width: number, height: number): void {
    resizeWindow(stubbedCall(this, "resizeTo"), Number(width), Number(height));
  }

  resizeBy(x: number, y: number): void {
    const self = stubbedCall(this, "resizeBy");
    resizeWindow(self, self[$innerWidth] + Number(x), self[$innerHeight] + Number(y));
  }

  moveTo(_x: number, _y: number): void {
    stubbedCall(this, "moveTo");
  }
  moveBy(_x: number, _y: number): void {
    stubbedCall(this, "moveBy");
  }

  // --- CSSOM -----------------------------------------------------------------------------------

  /** https://drafts.csswg.org/cssom/#dom-window-getcomputedstyle */
  getComputedStyle(element: Element, pseudoElement?: string | null): CSSStyleDeclaration {
    if (element === null || typeof element !== "object" || !($impl in element) || element[$impl].type !== 1) {
      throw new TypeError("Failed to execute 'getComputedStyle' on 'Window': parameter 1 is not of type 'Element'.");
    }
    // jsdom 26 ignores a pseudo-element and reports it (we compute it, as jsdom 31.1 does).
    if (pseudoElement !== undefined && pseudoElement !== null && String(pseudoElement) !== "") {
      reportNotImplemented(receiver(this, "getComputedStyle"), COMPUTED_STYLE_PSEUDO);
    }
    return windowHooks.getComputedStyle!(
      element,
      pseudoElement,
      receiver(this, "getComputedStyle"),
    ) as CSSStyleDeclaration;
  }

  /** https://drafts.csswg.org/cssom-view/#dom-window-matchmedia */
  matchMedia(query: string): MediaQueryList {
    if (arguments.length === 0) argumentsRequired("matchMedia", "Window", 1, 0);
    return new MediaQueryList(receiver(this, "matchMedia"), String(query).trim());
  }

  /** https://w3c.github.io/selection-api/#dom-window-getselection */
  getSelection(): unknown {
    return receiver(this, "getSelection").document.getSelection();
  }

  // --- animation frames, idle callbacks, tasks -----------------------------------------------

  /** https://html.spec.whatwg.org/#dom-animationframeprovider-requestanimationframe */
  requestAnimationFrame(callback: FrameRequestCallback): number {
    if (typeof callback !== "function") {
      throw new TypeError(
        "Failed to execute 'requestAnimationFrame' on 'Window': The callback provided as parameter 1 is not a function.",
      );
    }
    const self = receiver(this, "requestAnimationFrame");
    const id = ++self[$frameId];
    (self[$frameCallbacks] ??= new Map()).set(id, callback);
    // One timer per frame: every callback requested before the frame runs in it with the same
    // timestamp, like https://html.spec.whatwg.org/#run-the-animation-frame-callbacks.
    // Self-healing: in a shared realm (frameTimers) a frame timer scheduled on a fake clock that
    // has since been uninstalled (vi.useRealTimers()) never fires; re-arm on the current timers
    // instead of letting it wedge every later frame of this window.
    const timers = frameTimers(self);
    const pending = self[$frameTask];
    if (pending === null || pending.scheduledWith !== timers.setTimeout) {
      if (pending !== null) self._cancelTask(pending);
      self[$frameTask] = self._schedule(timers, runAnimationFrame, nextFrameDelay(self));
    }
    return id;
  }

  /** https://html.spec.whatwg.org/#animationframeprovider-cancelanimationframe */
  cancelAnimationFrame(handle: number): void {
    const self = receiver(this, "cancelAnimationFrame");
    self[$frameCallbacks]?.delete(handle);
    self[$runningFrame]?.delete(handle);
  }

  /** https://w3c.github.io/requestidlecallback/#the-requestidlecallback-method */
  requestIdleCallback(callback: (deadline: IdleDeadline) => void, options?: { timeout?: number }): number {
    if (typeof callback !== "function") {
      throw new TypeError(
        "Failed to execute 'requestIdleCallback' on 'Window': The callback provided as parameter 1 is not a function.",
      );
    }
    void options;
    const self = receiver(this, "requestIdleCallback");
    const id = ++self[$idleId];
    const map = (self[$idleCallbacks] ??= new Map());
    const task = self._task(() => {
      map.delete(id);
      const deadline = Date.now() + 50;
      callback({ didTimeout: false, timeRemaining: () => Math.max(0, deadline - Date.now()) });
    }, 1);
    if (task !== null) map.set(id, task);
    return id;
  }

  cancelIdleCallback(handle: number): void {
    const self = receiver(this, "cancelIdleCallback");
    const task = self[$idleCallbacks]?.get(handle);
    if (task === undefined) return;
    self[$idleCallbacks]!.delete(handle);
    self._cancelTask(task);
  }

  // --- timers (https://html.spec.whatwg.org/#timers) -------------------------------------------
  // The current host's timers (looked up per call, so fake timers installed on the host apply;
  // handles are the host's), owned by this window: close() clears the pending ones and a closed
  // window schedules nothing, like jsdom (window/timers.ts). clearTimeout/clearInterval are host
  // delegates (HOST_DELEGATES).

  /** https://html.spec.whatwg.org/#dom-settimeout */
  setTimeout(handler: unknown, timeout?: number, ...args: unknown[]): unknown {
    const self = receiver(this, "setTimeout");
    return startTimer(self, self._timerHost(), false, handler, timeout, args);
  }

  /** https://html.spec.whatwg.org/#dom-setinterval */
  setInterval(handler: unknown, timeout?: number, ...args: unknown[]): unknown {
    const self = receiver(this, "setInterval");
    return startTimer(self, self._timerHost(), true, handler, timeout, args);
  }

  /** @internal The global whose timer functions this window uses right now. */
  _timerHost(): Record<string, unknown> {
    const host = this[$host];
    return typeof host.setTimeout === "function"
      ? (host as unknown as Record<string, unknown>)
      : (globalThis as unknown as Record<string, unknown>);
  }

  /**
   * @internal Queue `callback` on the host's setTimeout (the current global one, so fake
   * timers apply). Tracked so close() cancels it. Returns null once the window is closed.
   */
  _task(callback: () => void, delay: number): PendingTask | null {
    return this._schedule(this._timerHost() as unknown as TaskTimers, callback, delay);
  }

  /** @internal _task on `timers`. */
  _schedule(timers: TaskTimers, callback: () => void, delay: number): PendingTask | null {
    if (this[$closed]) return null;
    const tasks = (this[$tasks] ??= new Set());
    const task: PendingTask = { handle: undefined, clear: timers.clearTimeout, scheduledWith: timers.setTimeout };
    task.handle = timers.setTimeout(() => {
      tasks.delete(task);
      callback.call(this);
    }, delay);
    tasks.add(task);
    return task;
  }

  /**
   * @internal Run `abort` when the window closes (in-flight XMLHttpRequests): returns the entry
   * to pass to _releaseCloseable once the work is done, or null if the window is already closed.
   */
  _closeable(abort: () => void): PendingTask | null {
    if (this[$closed]) return null;
    const task: PendingTask = { handle: undefined, clear: abort as PendingTask["clear"], scheduledWith: null };
    (this[$tasks] ??= new Set()).add(task);
    return task;
  }

  /** @internal Forget a _closeable entry without running it. */
  _releaseCloseable(task: PendingTask): void {
    this[$tasks]?.delete(task);
  }

  _cancelTask(task: PendingTask): void {
    if (this[$tasks]?.delete(task)) task.clear(task.handle as never);
  }

  // --- messaging & errors --------------------------------------------------------------------

  /** https://html.spec.whatwg.org/#dom-window-postmessage */
  postMessage(
    message: unknown,
    targetOrigin?: string | { targetOrigin?: string; transfer?: unknown[] },
    transfer?: unknown[],
  ): void {
    const self = receiver(this, "postMessage");
    let origin =
      typeof targetOrigin === "object" && targetOrigin !== null
        ? (targetOrigin.targetOrigin ?? "/")
        : (targetOrigin ?? "/");
    origin = String(origin);
    if (origin === "/") origin = self.origin;
    else if (origin !== "*") {
      const parsed = URL.parse(origin);
      if (parsed === null)
        throw new DOMException(
          `Failed to execute 'postMessage' on 'Window': Invalid target origin '${origin}' in a call to 'postMessage'.`,
          "SyntaxError",
        );
      origin = parsed.origin;
    }
    if (origin !== "*" && origin !== self.origin) return;
    const transferList = Array.isArray(transfer)
      ? transfer
      : typeof targetOrigin === "object" && targetOrigin !== null
        ? targetOrigin.transfer
        : undefined;
    // Step 5: StructuredSerializeWithTransfer, synchronously (DataCloneError is thrown to the
    // caller). The transfer list rides along in the clone so the deserialized transferred values
    // come back even when the message does not reference them.
    let data: unknown;
    let ports: unknown[] | undefined;
    if (transferList === undefined || transferList.length === 0) data = structuredClone(message);
    else {
      const record = structuredClone({ message, transferred: transferList }, { transfer: transferList as never[] });
      data = record.message;
      // Step 8.3: newPorts is the MessagePorts among the deserialized transferred values.
      const MessagePortClass = (globalThis as { MessagePort?: abstract new () => unknown }).MessagePort;
      ports = MessagePortClass === undefined ? [] : record.transferred.filter((v) => v instanceof MessagePortClass);
    }
    const source = self.origin;
    self._task(function (this: Window) {
      const MessageEvent = eventInterface("MessageEvent");
      // Step 8.4.
      this.dispatchEvent(new MessageEvent("message", { data, origin: source, source: this, ports }) as never);
    }, 0);
  }

  /**
   * https://html.spec.whatwg.org/#dom-reporterror — fires a cancelable `error` ErrorEvent at the
   * window; when nobody handles it the events area's uncaught-exception handler runs (test
   * environments make that fail the test).
   */
  reportError(error: unknown): void {
    reportException(error, receiver(this, "reportError"));
  }

  // --- browser chrome no-ops (https://html.spec.whatwg.org/#user-prompts) ----------------------

  alert(_message?: unknown): void {
    stubbedCall(this, "alert");
  }
  confirm(_message?: unknown): boolean {
    stubbedCall(this, "confirm");
    return false;
  }
  prompt(_message?: unknown, _default?: unknown): string | null {
    stubbedCall(this, "prompt");
    return null;
  }
  print(): void {
    stubbedCall(this, "print");
  }
  /** https://html.spec.whatwg.org/#dom-open — nothing is opened. */
  open(_url?: string, _target?: string, _features?: string): Window | null {
    stubbedCall(this, "open");
    return null;
  }
  stop(): void {}
  focus(): void {
    stubbedCall(this, "focus");
  }
  blur(): void {
    stubbedCall(this, "blur");
  }
  captureEvents(): void {}
  releaseEvents(): void {}

  /**
   * Close the window: cancels its pending timers, animation frames, idle callbacks and tasks and marks
   * it closed (like jsdom's/happy-dom's `window.close()`; docs/deviations.md). Test
   * environments call this on teardown.
   */
  _clearPendingWork(): void {
    clearTimers(this);
    const tasks = this[$tasks];
    if (tasks !== null) {
      for (const task of tasks) task.clear(task.handle as never);
      tasks.clear();
    }
    this[$frameCallbacks] = null;
    this[$runningFrame] = null;
    this[$frameTask] = null;
    this[$idleCallbacks] = null;
  }

  close(): void {
    if (this == null || this[$closed] === undefined) return receiver(this, "close").close();
    if (this[$closed]) return;
    this[$closed] = true;
    this._clearPendingWork();
    this[$mediaQueryLists]?.clear();
    this[$mediaQueryLists] = null;
    this[$shed]?.leave();
    if (this[$childWindows] !== null) {
      for (const child of this[$childWindows]) child.close();
      this[$childWindows] = null;
    }
    this[$parentWindow]?.[$childWindows]?.delete(this);
    // Custom element classes outlive windows: they stop reaching this one (html/custom-elements.ts).
    if (this[$customElements] !== null) windowHooks.closeCustomElementRegistry!(this[$customElements]);
    if (currentWindowOrNull() === this) setCurrentWindow(null);
  }

  // --- navigation internals --------------------------------------------------------------------

  /** @internal Location navigations (see History._navigate). */
  _navigate(url: URL, replace: boolean): void {
    this.history._navigate(url, replace);
  }

  /** @internal Set the document's URL. */
  _setURL(url: URL): void {
    this[$url] = url;
    this.document[$url] = url.href;
  }

  /** https://dom.spec.whatwg.org/#get-the-parent — a Window is the end of the propagation path. */
  override _getTheParent(_event: Event): EventTarget | null {
    return null;
  }

  get [Symbol.toStringTag](): string {
    return "Window";
  }
}

/** https://drafts.csswg.org/cssom-view/#dom-window-visualviewport (only with `visualViewport: true`) */
function visualViewportGetter(this: Window): VisualViewport {
  return (this[$visualViewport] ??= new VisualViewport(this));
}

/** https://html.spec.whatwg.org/#run-the-animation-frame-callbacks */
/**
 * Installed by src/html/focus.ts: the focus fixup step of "update the rendering"
 * (https://html.spec.whatwg.org/#update-the-rendering) runs on each animation frame.
 */
let renderingUpdateHook: ((doc: unknown) => void) | null = null;

export function setRenderingUpdateHook(fn: ((doc: unknown) => void) | null): void {
  renderingUpdateHook = fn;
}

/**
 * When the next animation frame runs (https://html.spec.whatwg.org/#rendering-opportunity is up to
 * the user agent): 16 ms after the request, like jsdom's frames, except while the virtual clock
 * skips idle time. Skipping makes a test's steps far faster than a person's, and a browser renders
 * while a page waits for the user: React Aria restores focus in a frame after a menu closes, and
 * user-event's next clicks (1 ms per wait) overtook a 16 ms frame. So there a frame runs at the
 * next timer turn, unless a frame callback requests it or it comes within 1 ms of the last frame
 * (the promise and scheduler work the callbacks start): animation loops stay 16 ms apart.
 */
function nextFrameDelay(window: Window): number {
  if (!clockSkipping() || window[$runningFrame] !== null) return 16;
  const last = window[$frameTime];
  return last !== -1 && (window[$host].performance ?? performance).now() - last < 1 ? 16 : 1;
}

/**
 * The timers frames run on: this realm's global ones, looked up at call time, as jsdom's frame
 * interval calls its realm's `setInterval`. In Vitest's default pools that global is the test's,
 * so fake timers control frames there as they control jsdom's. Under Jest and in Vitest's VM
 * contexts the test's global is another realm's, and its fake timers reach neither jsdom's frames
 * nor these: a frame requested through a requestAnimationFrame captured before
 * jest.useFakeTimers() (framer-motion's frame loop) still runs after jest.useRealTimers(). On the
 * fake clock it was lost, and the frame loop, waiting for it, never requested another. The
 * environment's skipping clock sits on that other global, so there frames go to it directly.
 */
function frameTimers(window: Window): TaskTimers {
  return clockSkipping() && window[$host] !== globalThis ? userAgentTimers : (globalThis as unknown as TaskTimers);
}

function runAnimationFrame(this: Window): void {
  this[$frameTask] = null;
  if (renderingUpdateHook !== null) renderingUpdateHook(this.document);
  const callbacks = this[$frameCallbacks];
  if (callbacks === null) return;
  this[$frameCallbacks] = null;
  this[$runningFrame] = callbacks;
  const now = (this[$host].performance ?? performance).now();
  this[$frameTime] = now;
  for (const [id, callback] of callbacks) {
    // Skip callbacks cancelled by an earlier callback in this frame.
    if (!callbacks.has(id)) continue;
    try {
      callback.call(this, now);
    } catch (error) {
      reportException(error, this);
    }
  }
  this[$runningFrame] = null;
}

/**
 * receiver() for a Window method jsdom stubs with a "Not implemented" report (browser/Window.js,
 * notImplementedMethodWrapper), reported for the jsdom profiles (window/not-implemented.ts).
 */
function stubbedCall(self: Window, method: string): Window {
  const window = receiver(self, method);
  if (notImplementedActive()) reportNotImplemented(window, stubbedMethod("Window", method));
  return window;
}

/** scroll()/scrollTo()/scrollBy(): records the position (there is no layout to scroll). */
function scrollWindow(self: Window, x?: number | { left?: number; top?: number; behavior?: string }, y?: number): void {
  if (typeof x === "object" && x !== null) {
    if (x.left !== undefined) self[$scrollX] = normalizeScroll(x.left);
    if (x.top !== undefined) self[$scrollY] = normalizeScroll(x.top);
  } else if (x !== undefined) {
    self[$scrollX] = normalizeScroll(x);
    self[$scrollY] = normalizeScroll(y ?? 0);
  }
}

/** resizeTo()/resizeBy(): set the viewport size, report media query changes and fire `resize`. */
function resizeWindow(self: Window, width: number, height: number): void {
  self[$innerWidth] = width;
  self[$innerHeight] = height;
  if (self[$mediaQueryLists]?.size) reportMediaQueryChanges(self);
  self.dispatchEvent(new Event("resize"));
}

function normalizeScroll(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

// Host (Node) globals every window exposes by delegation rather than by copy. Reads go to the
// current host global, so a faked `setTimeout` is what `window.setTimeout` returns.
// setTimeout/setInterval are Window methods (tracked, see window/timers.ts); AbortSignal is the
// host's with a window-timer timeout() (window/abort.ts). Not exposed, like
// jsdom (docs/deviations.md): fetch, Request, Response — with them present fetch mocks such as
// jest-fetch-mock skip their polyfill and resolve relative URLs differently.
export const HOST_DELEGATES = [
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
  "structuredClone",
  "atob",
  "btoa",
  "crypto",
  "performance",
  "console",
  "URL",
  "URLSearchParams",
  "URLPattern",
  "AbortController",
  "Blob",
  "File",
  "TextEncoder",
  "TextDecoder",
  "TextEncoderStream",
  "TextDecoderStream",
  "ReadableStream",
  "ReadableStreamDefaultReader",
  "ReadableByteStreamController",
  "WritableStream",
  "WritableStreamDefaultWriter",
  "TransformStream",
  "ByteLengthQueuingStrategy",
  "CountQueuingStrategy",
  "CompressionStream",
  "DecompressionStream",
  "Headers",
  "FormData",
  "BroadcastChannel",
  "MessageChannel",
  "MessagePort",
  "WebSocket",
  "DOMException",
  "QuotaExceededError",
  "Crypto",
  "CryptoKey",
  "SubtleCrypto",
  "PerformanceEntry",
  "PerformanceMark",
  "PerformanceMeasure",
  "PerformanceObserver",
  "PerformanceObserverEntryList",
  "PerformanceResourceTiming",
  "WebAssembly",
  "Intl",
] as const;

// https://html.spec.whatwg.org/#globaleventhandlers + #windoweventhandlers
installEventHandlers(Window.prototype, "window");

// https://html.spec.whatwg.org/#barprop
const BAR_PROP = Object.freeze({ visible: true });
for (const name of ["locationbar", "menubar", "personalbar", "scrollbars", "statusbar", "toolbar"]) {
  Object.defineProperty(Window.prototype, name, { get: () => BAR_PROP, enumerable: true, configurable: true });
}

/** Once per process: interface objects and host delegates on Window.prototype. */
function preparePrototype(): void {
  prototypeReady = true;
  const proto = Window.prototype;
  ensureInterfaces(proto, { DOMStringList, AbortSignal });
  for (const name of HOST_DELEGATES) {
    if (name in proto) continue;
    Object.defineProperty(proto, name, {
      get(this: Window) {
        return (
          (this[$host] as unknown as Record<string, unknown>)[name] ?? (globalThis as Record<string, unknown>)[name]
        );
      },
      set(this: Window, value: unknown) {
        Object.defineProperty(this, name, { value, writable: true, enumerable: true, configurable: true });
      },
      enumerable: false,
      configurable: true,
    });
  }
}

/** The interface objects every window exposes (name → class). */
export function windowInterfaces(): InterfaceMap {
  if (!prototypeReady) preparePrototype();
  return ensureInterfaces(Window.prototype, { DOMStringList, AbortSignal });
}

export function createWindow(options?: WindowOptions): Window {
  return new Window(options);
}

/**
 * @internal Create an iframe's nested browsing context (window/browsing-context.ts):
 * https://html.spec.whatwg.org/#create-a-new-child-navigable. Any `src` is treated as
 * about:blank content (never fetched) with the document URL set to it.
 */
function createNestedWindow(frameElement: Element, parent: Window, src: string | null, srcdoc: string | null): Window {
  let url = "about:blank";
  if (srcdoc !== null) url = "about:srcdoc";
  else if (src !== null && src !== "") url = URL.parse(src, parent.document.baseURI)?.href ?? "about:blank";
  const win = new Window(
    {
      url,
      width: parent[$innerWidth],
      height: parent[$innerHeight],
      devicePixelRatio: parent[$devicePixelRatio],
      userAgent: parent[$options].userAgent,
      layout: parent[$options].layout,
    },
    { parent, frameElement, srcdoc },
  );
  // https://html.spec.whatwg.org/#concept-document-about-base-url: an about:blank or about:srcdoc
  // document snapshots its creator's (the container document's) base URL when it is created
  // (https://html.spec.whatwg.org/#create-a-new-child-navigable; srcdoc documents likewise).
  if (url === "about:blank" || url === "about:srcdoc") win.document[$aboutBase] = parent.document.baseURI;
  return win;
}
setNestedWindowFactory(createNestedWindow);
