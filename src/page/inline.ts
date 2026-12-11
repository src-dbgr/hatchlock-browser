/**
 * The inline menu (concept 7.4): a small Hatchlock button next to a focused login field of the top document. It
 * runs as a content script that the background registers only while the user has the menu on and has granted the
 * permission to access websites (background/inline.ts).
 *
 * It **never fills** and never receives a candidate or a secret. A click on the button only asks the background to
 * open the extension's own UI (the toolbar popup, or a small extension window), where the user picks the login and
 * the fill runs through the popup's path with all its checks (inject.ts).
 *
 * The 2025 DOM-based extension clickjacking research made injected UI transparent, covered it, or moved it under the
 * cursor so that the user clicked it unknowingly. Against that:
 *
 * - the button lives in a **closed** shadow root of a host in the **top layer** (`popover`): no content of the page
 *   outside the top layer can paint over it; its styles are `!important` rules of the shadow root (constructed
 *   style sheets where the browser allows them, so no inline style meets the page's CSP), which beat any rule of
 *   the page;
 * - every show and every click repeats the checks of 7.3 for the field and for the button: connected, in the
 *   viewport, the expected size and place, `visibility: visible`, opacity 1, no transform, filter, clip, mask or
 *   blending on the button and on `html`, the topmost element at its centre and corners, no other top-layer element
 *   (popover, modal dialog, fullscreen) over it or painting a backdrop, and, where the browser has
 *   IntersectionObserver v2 (Chromium), reported visible;
 * - styles are watched (`MutationObserver` on the host, `html`, `body` and the field's ancestors; toggles of
 *   popovers; scrolling and resizing); a change of the host that is not ours (style, attribute, `hidePopover`)
 *   takes the button away until the field is focused again, any other relevant change restarts the display time;
 * - a click counts only if it is trusted (`isTrusted`), lands on the button, and comes at least
 *   `MIN_DISPLAY_MS` after the button last appeared, moved or changed, or the page's window got the focus back
 *   (click timing); while the window has no focus there is no button;
 * - every DOM method and accessor comes from the prototypes (dom.ts: DOM clobbering), and a check that throws
 *   counts as failed.
 *
 * The page can still keep the button from working (availability) or make it appear when the user is about to
 * click elsewhere: the click then opens the Hatchlock popup, which shows what it would fill and where.
 */

import { t, uiLanguage } from '../shared/i18n';
import { dom, knowsSelector, shadowRootOf } from './dom';
import { loginFieldOf } from './fields';

/** The button's size in CSS pixels. */
export const BUTTON_SIZE = 24;
/** How long the button must have been in place, unchanged, before a click counts. */
export const MIN_DISPLAY_MS = 500;
/** At most one open request per this many milliseconds. */
export const MIN_SEND_INTERVAL_MS = 1000;
/** Fields smaller than this (CSS pixels) are not offered. */
const MIN_FIELD = 8;

export interface InlineEnv {
  readonly win: Window & typeof globalThis;
  readonly doc: Document;
  /** Asks the background to open the extension's UI. It sends nothing of the page, not even a position. */
  send(): Promise<unknown>;
  now(): number;
  /** Whether the browser generated the event (tests replace it: jsdom cannot make a trusted event). */
  readonly isTrusted?: ((event: Event) => boolean) | undefined;
  /** Runs `fn` every `ms` milliseconds until the returned function is called (default: the window's timers). */
  readonly every?: ((fn: () => void, ms: number) => () => void) | undefined;
}

const STYLE = `
:host {
  position: fixed !important; inset: auto !important; margin: 0 !important; padding: 0 !important;
  border: 0 !important; width: ${BUTTON_SIZE}px !important; height: ${BUTTON_SIZE}px !important;
  min-width: 0 !important; min-height: 0 !important; max-width: none !important; max-height: none !important;
  overflow: visible !important; background: transparent !important; color-scheme: light dark !important;
  opacity: 1 !important; visibility: visible !important; transform: none !important; translate: none !important;
  rotate: none !important; scale: none !important; filter: none !important; backdrop-filter: none !important;
  clip-path: none !important; mask: none !important; mix-blend-mode: normal !important; zoom: 1 !important;
  pointer-events: auto !important; box-shadow: none !important; outline: none !important;
  content-visibility: visible !important; transition: none !important; animation: none !important;
}
:host(:not(:popover-open)) { display: none !important; }
button {
  all: initial; box-sizing: border-box; display: flex; align-items: center; justify-content: center;
  width: ${BUTTON_SIZE}px; height: ${BUTTON_SIZE}px; padding: 0; margin: 0; cursor: pointer;
  border-radius: 6px; border: 1px solid #ffffff; box-shadow: 0 0 0 1px #0b1513;
  background: #0f6e63; color: #ffffff;
}
button:hover { background: #0c5a51; }
button:focus-visible { outline: 2px solid #0b1513; outline-offset: 0; box-shadow: 0 0 0 4px #ffffff; }
svg { width: 14px; height: 14px; pointer-events: none; fill: currentColor; }
`;

/** The selectors of elements in the top layer that may paint over the button. */
const TOP_LAYER = [':popover-open', 'dialog:modal', ':fullscreen', 'select:open'];
/** The most elements the search for top-layer elements in shadow trees looks at (Firefox). */
export const SHADOW_SCAN_LIMIT = 20_000;
/** How often the shadow trees are searched again while the button is shown (Firefox). */
export const SHADOW_RESCAN_MS = 250;

/** A rectangle in viewport coordinates. */
interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function intersects(a: Box, b: DOMRect): boolean {
  return b.width > 0 && b.height > 0 && a.left < b.right && a.left + a.width > b.left && a.top < b.bottom
    && a.top + a.height > b.top;
}

/** No computed style that can hide, fade, distort or move an element without opacity. */
function unaltered(style: CSSStyleDeclaration): boolean {
  const get = (name: string): string => style.getPropertyValue(name).trim();
  const none = (name: string): boolean => {
    const value = get(name);
    return value === '' || value === 'none';
  };
  const blend = get('mix-blend-mode');
  return none('filter') && none('backdrop-filter') && none('clip-path') && none('mask-image')
    && none('-webkit-mask-image') && (blend === '' || blend === 'normal') && get('content-visibility') !== 'hidden';
}

/** Additionally no transform of any kind, zoom 1 and no clip: for the button and `html`, which we expect plain. */
function plain(style: CSSStyleDeclaration): boolean {
  const get = (name: string): string => style.getPropertyValue(name).trim();
  const none = (name: string): boolean => {
    const value = get(name);
    return value === '' || value === 'none';
  };
  const zoom = get('zoom');
  const clip = get('clip');
  return unaltered(style) && none('transform') && none('translate') && none('rotate') && none('scale')
    && (zoom === '' || zoom === '1' || zoom === 'normal') && (clip === '' || clip === 'auto');
}

/** Whether a pseudo-element such as `::backdrop` paints anything. */
function backdropPaints(style: CSSStyleDeclaration): boolean {
  const get = (name: string): string => style.getPropertyValue(name).trim();
  const color = get('background-color').replace(/\s/g, '');
  const image = get('background-image');
  const filter = get('backdrop-filter');
  const transparent = color === '' || color === 'transparent' || /^rgba\([^,]+,[^,]+,[^,]+,0\)$/.test(color);
  return !transparent || (image !== '' && image !== 'none') || (filter !== '' && filter !== 'none');
}

export class InlineMenu {
  private field: HTMLInputElement | null = null;
  private host: HTMLElement | null = null;
  private button: HTMLButtonElement | null = null;
  private positionSheet: { set(left: number, top: number): void } | null = null;
  private placed: Box | null = null;
  private shown = false;
  private visibleSince = 0;
  /** A change of the host that was not ours: no button until the field is focused again. */
  private tampered = false;
  /** Escape: no button until the field is focused again. */
  private dismissed = false;
  private ourToggle = false;
  private refocusing = false;
  /** In `show()`: the checks that are too costly for every update (the shadow-tree search) run as well. */
  private showing = false;
  /** Every host we made, also the ones already taken away (their late `toggle` events are ours). */
  private readonly ours = new WeakSet<Element>();
  private lastSend = Number.NEGATIVE_INFINITY;
  private ioVisible = false;
  private mutations: MutationObserver | null = null;
  private children: MutationObserver | null = null;
  private intersections: IntersectionObserver | null = null;
  private running = false;
  /** Shadow roots that got our `toggle` and `close` listeners (the search found them). */
  private listened: DocumentFragment[] = [];
  private readonly listenedSet = new WeakSet<DocumentFragment>();
  private stopRescan: (() => void) | null = null;
  private readonly hasV2: boolean;

  constructor(private readonly env: InlineEnv) {
    const entry = (env.win as unknown as { IntersectionObserverEntry?: { prototype: object } })
      .IntersectionObserverEntry;
    this.hasV2 = typeof env.win.IntersectionObserver === 'function' && entry !== undefined
      && 'isVisible' in entry.prototype;
  }

  /**
   * Starts watching for focused login fields. Nothing at all in a frame, in a document with an opaque origin
   * (sandboxed), on a page that is not http(s), or in a browser without the popover API.
   */
  start(): boolean {
    const { win, doc } = this.env;
    if (this.running) {
      return true;
    }
    let top: boolean;
    try {
      top = win.top === win.self;
    } catch {
      top = false;
    }
    const protocol = win.location.protocol;
    if (!top || win.origin === 'null' || (protocol !== 'https:' && protocol !== 'http:')
      || typeof win.HTMLElement.prototype.showPopover !== 'function') {
      return false;
    }
    this.running = true;
    dom.listen(doc, 'focusin', this.onFocusIn, true);
    dom.listen(doc, 'focusout', this.onFocusOut, true);
    dom.listen(doc, 'keydown', this.onKeyDown, true);
    dom.listen(doc, 'toggle', this.onToggleElsewhere, true);
    dom.listen(doc, 'close', this.onToggleElsewhere, true);
    dom.listen(doc, 'fullscreenchange', this.onLayout, true);
    dom.listen(doc, 'visibilitychange', this.onVisibility, true);
    dom.listen(win, 'scroll', this.onLayout, { capture: true, passive: true });
    dom.listen(win, 'resize', this.onLayout, { passive: true });
    dom.listen(win, 'focus', this.onWindowFocus);
    dom.listen(win, 'blur', this.onWindowBlur);
    const active = dom.activeElement(doc);
    if (active instanceof win.HTMLInputElement) {
      this.focus(active);
    }
    return true;
  }

  /** Stops watching and takes the button away (the menu was turned off, or the extension went away). */
  stop(): void {
    const { win, doc } = this.env;
    this.running = false;
    this.hide();
    this.field = null;
    dom.unlisten(doc, 'focusin', this.onFocusIn, true);
    dom.unlisten(doc, 'focusout', this.onFocusOut, true);
    dom.unlisten(doc, 'keydown', this.onKeyDown, true);
    dom.unlisten(doc, 'toggle', this.onToggleElsewhere, true);
    dom.unlisten(doc, 'close', this.onToggleElsewhere, true);
    for (const root of this.listened) {
      dom.unlisten(root, 'toggle', this.onToggleElsewhere, true);
      dom.unlisten(root, 'close', this.onToggleElsewhere, true);
    }
    this.listened = [];
    dom.unlisten(doc, 'fullscreenchange', this.onLayout, true);
    dom.unlisten(doc, 'visibilitychange', this.onVisibility, true);
    dom.unlisten(win, 'scroll', this.onLayout, { capture: true });
    dom.unlisten(win, 'resize', this.onLayout);
    dom.unlisten(win, 'focus', this.onWindowFocus);
    dom.unlisten(win, 'blur', this.onWindowBlur);
  }

  /** Where the button is now (viewport coordinates), null while hidden. */
  get placement(): Box | null {
    return this.shown ? this.placed : null;
  }

  // ------------------------------------------------------------------ events of the page

  private readonly onFocusIn = (event: Event): void => {
    if (this.refocusing || (this.host !== null && event.target === this.host)) {
      return; // the focus moved to our button, or we gave it back to the field
    }
    const target = event.composedPath()[0];
    if (target instanceof this.env.win.HTMLInputElement) {
      this.focus(target);
    } else {
      this.hide();
      this.field = null;
    }
  };

  private readonly onFocusOut = (event: FocusEvent): void => {
    const to = event.relatedTarget;
    if (this.host !== null && (to === this.host || to === this.field)) {
      return; // between the field and our button
    }
    if (event.target === this.field || (this.host !== null && event.target === this.host)) {
      this.hide();
    }
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!this.shown || this.field === null) {
      return;
    }
    const onField = event.target === this.field;
    const onButton = this.host !== null && event.target === this.host;
    if (!onField && !onButton) {
      return;
    }
    if (event.key === 'Escape') {
      const field = this.field;
      this.hide();
      if (onButton) {
        this.refocus(field);
      }
      this.dismissed = true;
      event.stopPropagation();
      event.preventDefault();
    } else if (onField && event.key === 'ArrowDown' && event.altKey && !event.ctrlKey && !event.metaKey) {
      // the keyboard way to the button: Alt+Down from the field; Enter or Space then activates it
      this.button?.focus({ preventScroll: true });
      event.stopPropagation();
      event.preventDefault();
    }
  };

  /** Another element of the page opened or closed a popover: everything is checked again, the clock restarts. */
  private readonly onToggleElsewhere = (event: Event): void => {
    if (event.target instanceof this.env.win.Element && this.ours.has(event.target)) {
      return;
    }
    if (this.shown) {
      this.visibleSince = this.env.now();
      this.update(true);
    }
  };

  private readonly onLayout = (): void => {
    if (this.field !== null && !this.tampered && !this.dismissed) {
      this.update(false);
    }
  };

  /** The page's window got the focus back (from another window, possibly opened by the page): the clock restarts. */
  private readonly onWindowFocus = (): void => {
    if (this.shown) {
      this.visibleSince = this.env.now();
    }
    this.onLayout();
  };

  /** The page's window lost the focus: no button meanwhile. */
  private readonly onWindowBlur = (): void => {
    this.hide();
  };

  private readonly onVisibility = (): void => {
    if (dom.visibilityState(this.env.doc) !== 'visible') {
      this.hide();
    }
  };

  /** Gives the field the focus back without that counting as the user focusing it again. */
  private refocus(field: HTMLInputElement): void {
    if (dom.activeElement(this.env.doc) === field) {
      return;
    }
    this.refocusing = true;
    try {
      field.focus({ preventScroll: true });
    } finally {
      this.refocusing = false;
    }
  }

  private focus(input: HTMLInputElement): void {
    this.hide();
    this.tampered = false;
    this.dismissed = false;
    this.field = loginFieldOf(input, this.env.doc) === null ? null : input;
    if (this.field !== null) {
      this.update(false);
    }
  }

  // ------------------------------------------------------------------ showing and hiding

  /** Where the button belongs for the field now: inside its right edge, vertically centred; null if nowhere. */
  private target(field: HTMLInputElement): Box | null {
    const r = field.getBoundingClientRect();
    const narrow = r.width < BUTTON_SIZE * 4;
    const left = Math.round(narrow ? r.right + 4 : r.right - BUTTON_SIZE - 4);
    const top = Math.round(r.top + (r.height - BUTTON_SIZE) / 2);
    const box = { left, top, width: BUTTON_SIZE, height: BUTTON_SIZE };
    const { innerWidth, innerHeight } = this.env.win;
    if (left < 0 || top < 0 || left + BUTTON_SIZE > innerWidth || top + BUTTON_SIZE > innerHeight) {
      return null;
    }
    return box;
  }

  /**
   * Shows the button for the current field, or moves it, or hides it if a check fails. A move restarts the display
   * time, and so does `restart`.
   */
  private update(restart: boolean): void {
    const field = this.field;
    if (field === null || this.tampered || this.dismissed) {
      this.hide();
      return;
    }
    const box = this.fieldVisible(field) ? this.target(field) : null;
    if (box === null) {
      this.hide();
      return;
    }
    if (!this.shown || this.host === null || !this.host.isConnected) {
      this.show(box);
      return;
    }
    const p = this.placed;
    if (p === null || p.left !== box.left || p.top !== box.top) {
      this.place(box);
      restart = true;
    }
    if (restart) {
      this.visibleSince = this.env.now();
    }
    if (!this.buttonVisible(false)) {
      this.hide();
    }
  }

  private show(box: Box): void {
    this.hide();
    const { doc, win } = this.env;
    const host = dom.createElement(doc, 'div');
    host.setAttribute('popover', 'manual');
    const root = host.attachShadow({ mode: 'closed' });
    this.positionSheet = this.styles(root);
    const button = dom.createElement(doc, 'button') as HTMLButtonElement;
    button.type = 'button';
    // the name in the browser's language (the page's own language may differ, hence lang on the button)
    button.setAttribute('aria-label', t('inline_buttonLabel'));
    button.setAttribute('lang', uiLanguage());
    button.title = 'Hatchlock';
    button.append(this.icon());
    button.addEventListener('pointerdown', this.onPress);
    button.addEventListener('mousedown', this.onPress);
    button.addEventListener('click', this.onClick);
    root.append(button);
    host.addEventListener('beforetoggle', this.onHostToggle);
    host.addEventListener('toggle', this.onHostToggle);
    this.ours.add(host);
    this.host = host;
    this.button = button;
    this.place(box);
    dom.documentElement(doc).append(host);
    this.ourToggle = true;
    try {
      host.showPopover();
    } catch {
      this.ourToggle = false;
      this.hide();
      return;
    } finally {
      this.ourToggle = false;
    }
    this.shown = true;
    this.visibleSince = this.env.now();
    this.ioVisible = false;
    // styles and attributes that can hide, move or cover anything, anywhere; and the children of html (our host)
    this.mutations = new win.MutationObserver((records) => {
      this.onMutations(records);
    });
    this.mutations.observe(dom.documentElement(doc), { attributes: true, subtree: true,
      attributeFilter: ['style', 'class', 'hidden', 'open', 'popover', 'inert', 'dir'] });
    this.children = new win.MutationObserver((records) => {
      this.onMutations(records);
    });
    this.children.observe(dom.documentElement(doc), { childList: true });
    if (this.hasV2) {
      this.intersections = new win.IntersectionObserver((entries) => {
        for (const entry of entries) {
          this.ioVisible = (entry as IntersectionObserverEntry & { isVisible?: boolean }).isVisible === true;
          if (!this.ioVisible) {
            this.visibleSince = this.env.now();
          }
        }
      }, { trackVisibility: true, delay: 100 } as IntersectionObserverInit);
      this.intersections.observe(host);
    } else {
      // without IntersectionObserver v2 the shadow trees are searched again, lightly, while the button is shown:
      // a popover opened in a shadow root whose toggle event we did not see yet still takes the button away
      this.stopRescan = this.every(() => {
        const h = this.host;
        if (!this.shown || h === null || this.placed === null) {
          return;
        }
        let covered: boolean;
        try {
          covered = this.coveredInShadowTrees(h, dom.rect(h));
        } catch {
          covered = true;
        }
        if (covered) {
          this.hide();
        }
      }, SHADOW_RESCAN_MS);
    }
    this.showing = true;
    try {
      if (!this.buttonVisible(false)) {
        this.hide();
      }
    } finally {
      this.showing = false;
    }
  }

  private every(fn: () => void, ms: number): () => void {
    if (this.env.every !== undefined) {
      return this.env.every(fn, ms);
    }
    const id = this.env.win.setInterval(fn, ms);
    return () => this.env.win.clearInterval(id);
  }

  private hide(): void {
    this.stopRescan?.();
    this.stopRescan = null;
    this.mutations?.disconnect();
    this.mutations = null;
    this.children?.disconnect();
    this.children = null;
    this.intersections?.disconnect();
    this.intersections = null;
    const host = this.host;
    this.host = null;
    this.button = null;
    this.positionSheet = null;
    this.placed = null;
    this.shown = false;
    this.ioVisible = false;
    if (host !== null) {
      this.ourToggle = true;
      try {
        if (!knowsSelector(this.env.doc, ':popover-open') || dom.matches(host, ':popover-open')) {
          host.hidePopover();
        }
      } catch {
        // jsdom and old browsers: the host is removed below anyway
      } finally {
        this.ourToggle = false;
      }
      host.remove();
    }
  }

  private place(box: Box): void {
    this.placed = box;
    this.positionSheet?.set(box.left, box.top);
  }

  /**
   * The shadow root's styles: constructed style sheets where the browser lets the content script adopt them (no
   * inline style, so a page's CSP does not apply), else a `<style>` element in the shadow root.
   */
  private styles(root: ShadowRoot): { set(left: number, top: number): void } {
    const { win, doc } = this.env;
    const position = (left: number, top: number): string =>
      `:host { left: ${left}px !important; top: ${top}px !important; }`;
    try {
      const Sheet = win.CSSStyleSheet as unknown as { new(): CSSStyleSheet };
      const base = new Sheet();
      base.replaceSync(STYLE);
      const pos = new Sheet();
      pos.replaceSync(position(0, 0));
      root.adoptedStyleSheets = [base, pos];
      if (root.adoptedStyleSheets.length !== 2) {
        throw new Error('not adopted');
      }
      return { set: (left, top) => pos.replaceSync(position(left, top)) };
    } catch {
      const base = dom.createElement(doc, 'style');
      base.textContent = STYLE;
      const pos = dom.createElement(doc, 'style');
      pos.textContent = position(0, 0);
      root.append(base, pos);
      return { set: (left, top) => {
        pos.textContent = position(left, top);
      } };
    }
  }

  private icon(): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = dom.createElementNS(this.env.doc, ns, 'svg') as SVGSVGElement;
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = dom.createElementNS(this.env.doc, ns, 'path');
    // a padlock
    path.setAttribute('d', 'M5 7V5a3 3 0 0 1 6 0v2h1a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h1zm1.5 '
      + '0h3V5a1.5 1.5 0 0 0-3 0v2z');
    svg.append(path);
    return svg;
  }

  // ------------------------------------------------------------------ watching

  private onMutations(records: readonly MutationRecord[]): void {
    if (!this.shown || this.host === null) {
      return;
    }
    const { doc } = this.env;
    let restart = false;
    for (const record of records) {
      if (record.target === this.host) {
        this.tamper();
        return;
      }
      if (record.type === 'childList') {
        if (Array.from(record.removedNodes).includes(this.host) || !this.host.isConnected) {
          this.tamper();
          return;
        }
        continue;
      }
      const target = record.target;
      if (target === dom.documentElement(doc) || target === dom.body(doc)
        || (this.field !== null && dom.contains(target, this.field))) {
        restart = true;
      } else if (target instanceof this.env.win.Element && this.placed !== null
        && intersects(this.placed, dom.rect(target))) {
        restart = true;
      }
    }
    this.update(restart);
  }

  /**
   * A popover toggle of our host that we did not make (the page called `hidePopover`): `beforetoggle` is dispatched
   * synchronously inside our own calls, `toggle` later, so the latter is judged by its new state.
   */
  private readonly onHostToggle = (event: Event): void => {
    if (event.currentTarget !== this.host) {
      return; // a host we already took away
    }
    const newState = (event as Event & { newState?: string }).newState;
    if (event.type === 'beforetoggle' ? !this.ourToggle : newState !== 'open') {
      this.tamper();
    }
  };

  private tamper(): void {
    this.tampered = true;
    this.hide();
  }

  // ------------------------------------------------------------------ the checks (7.3)

  /** The parent in the flat tree for the checks: the parent element, or the host of a shadow root. */
  private parentOf(node: Element): Element | null {
    const parent = dom.parentElement(node);
    if (parent !== null) {
      return parent;
    }
    const root = dom.rootNode(node);
    return root instanceof this.env.win.ShadowRoot ? dom.hostOf(root) : null;
  }

  /** The field: connected, enabled, in the viewport, 8x8, visible, opaque up to the root, on top at its centre. */
  private fieldVisible(field: HTMLInputElement): boolean {
    const { win, doc } = this.env;
    if (!field.isConnected || field.disabled || field.readOnly) {
      return false;
    }
    const r = field.getBoundingClientRect();
    if (r.width < MIN_FIELD || r.height < MIN_FIELD || r.left < 0 || r.top < 0 || r.right > win.innerWidth
      || r.bottom > win.innerHeight) {
      return false;
    }
    if (win.getComputedStyle(field).visibility !== 'visible') {
      return false;
    }
    // the field and every ancestor, through shadow hosts, html included; the hosts of shadow roots on the way
    const hosts = new Set<Element>();
    const root = dom.documentElement(doc);
    let reachedRoot = false;
    for (let node: Element | null = field; node !== null; node = this.parentOf(node)) {
      const style = win.getComputedStyle(node);
      if (style.display === 'none' || Number.parseFloat(style.opacity) !== 1 || !unaltered(style)) {
        return false;
      }
      if (dom.parentElement(node) === null && node !== root) {
        const shadow = dom.rootNode(node);
        if (shadow instanceof win.ShadowRoot) {
          hosts.add(dom.hostOf(shadow));
        }
      }
      reachedRoot = node === root;
    }
    if (!reachedRoot) {
      return false;
    }
    // on top at its centre: the field, or the shadow host it is in (elementsFromPoint retargets to the document)
    const hits = dom.elementsFromPoint(doc, r.left + r.width / 2, r.top + r.height / 2);
    const top = hits?.find((el) => el !== this.host);
    return top !== undefined && (top === field || hosts.has(top));
  }

  /**
   * The button: our host, in the top layer, where we put it, plain (no opacity, transform, filter, clip …) and on
   * top; `html` plain as well; no other top-layer element over it; with `forClick` also reported visible by
   * IntersectionObserver v2 where the browser has it, else (Firefox) no top-layer element inside a shadow tree
   * either. Any exception counts as hidden.
   */
  private buttonVisible(forClick: boolean): boolean {
    try {
      return this.buttonChecks(forClick);
    } catch {
      return false;
    }
  }

  private buttonChecks(forClick: boolean): boolean {
    const { win, doc } = this.env;
    const host = this.host;
    const placed = this.placed;
    const root = dom.documentElement(doc);
    if (host === null || placed === null || !dom.isConnected(host) || dom.parentNode(host) !== root
      || dom.getAttribute(host, 'popover') !== 'manual' || dom.attributeCount(host) !== 1) {
      return false;
    }
    if (knowsSelector(doc, ':popover-open') && !dom.matches(host, ':popover-open')) {
      return false;
    }
    for (const node of [host, root]) {
      const style = win.getComputedStyle(node);
      if (style.display === 'none' || style.visibility !== 'visible' || Number.parseFloat(style.opacity) !== 1
        || !plain(style) || (node === host && style.pointerEvents === 'none')) {
        return false;
      }
    }
    const r = dom.rect(host);
    if (Math.abs(r.left - placed.left) > 1 || Math.abs(r.top - placed.top) > 1
      || Math.abs(r.width - BUTTON_SIZE) > 1 || Math.abs(r.height - BUTTON_SIZE) > 1
      || r.left < 0 || r.top < 0 || r.right > win.innerWidth || r.bottom > win.innerHeight) {
      return false;
    }
    const inset = 3;
    const points: [number, number][] = [[r.left + r.width / 2, r.top + r.height / 2], [r.left + inset, r.top + inset],
      [r.right - inset, r.top + inset], [r.left + inset, r.bottom - inset], [r.right - inset, r.bottom - inset]];
    for (const [x, y] of points) {
      const hits = dom.elementsFromPoint(doc, x, y);
      if (hits === null || hits[0] !== host) {
        return false;
      }
    }
    if (this.coveredInTopLayer(host, r, [doc])) {
      return false;
    }
    if (!this.hasV2 && (forClick || this.showing) && this.coveredInShadowTrees(host, r)) {
      return false;
    }
    return !forClick || !this.hasV2 || this.ioVisible;
  }

  /**
   * Content outside the top layer cannot paint over the button; another top-layer element can, even one that takes
   * no pointer events (and so is not seen by elementsFromPoint), or through its `::backdrop`: an open popover over
   * it or with a painted backdrop, any modal dialog, any fullscreen element, any open select picker. A selector the
   * engine does not know has no matches there; a query that throws counts as covered.
   */
  private coveredInTopLayer(host: HTMLElement, r: DOMRect, scopes: readonly (Document | DocumentFragment)[]): boolean {
    const { win, doc } = this.env;
    for (const selector of TOP_LAYER) {
      if (!knowsSelector(doc, selector)) {
        continue;
      }
      for (const scope of scopes) {
        for (const other of dom.querySelectorAll(scope, selector)) {
          if (other === host) {
            continue;
          }
          if (selector !== ':popover-open' || intersects(r, dom.rect(other))
            || backdropPaints(win.getComputedStyle(other, '::backdrop'))) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Without IntersectionObserver v2: top-layer elements inside shadow trees (open or closed, through the browser's
   * extension API), which a query of the document does not reach. At most `SHADOW_SCAN_LIMIT` elements are looked
   * at; a page with more counts as covered (fails closed). Every root found gets capture listeners for `toggle` and
   * `close` (they restart the display time, as for the document).
   */
  private coveredInShadowTrees(host: HTMLElement, r: DOMRect): boolean {
    const pending: (Document | DocumentFragment)[] = [this.env.doc];
    const roots: DocumentFragment[] = [];
    let seen = 0;
    while (pending.length > 0) {
      const scope = pending.pop()!;
      for (const el of dom.querySelectorAll(scope, '*')) {
        if (++seen > SHADOW_SCAN_LIMIT) {
          return true;
        }
        if (el === host) {
          continue;
        }
        const shadow = shadowRootOf(el);
        if (shadow !== null) {
          roots.push(shadow);
          pending.push(shadow);
          if (!this.listenedSet.has(shadow)) {
            // toggle and close do not cross a shadow boundary to the document's capture listener
            this.listenedSet.add(shadow);
            this.listened.push(shadow);
            dom.listen(shadow, 'toggle', this.onToggleElsewhere, true);
            dom.listen(shadow, 'close', this.onToggleElsewhere, true);
          }
        }
      }
    }
    return roots.length > 0 && this.coveredInTopLayer(host, r, roots);
  }

  // ------------------------------------------------------------------ the click

  /** Keeps the focus in the field when the button is pressed with a pointer. */
  private readonly onPress = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  private readonly onClick = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    const trusted = this.env.isTrusted?.(event) ?? event.isTrusted;
    const button = this.button;
    if (!trusted || button === null || event.target !== button) {
      return;
    }
    // changes the page made just before the click are looked at first
    const pending = [...this.mutations?.takeRecords() ?? [], ...this.children?.takeRecords() ?? []];
    if (pending.length > 0) {
      this.onMutations(pending);
    }
    const field = this.field;
    if (!this.shown || field === null || this.button !== button) {
      return;
    }
    // the field must still be where the button was put for it, the button unchanged and long enough in place
    const now = this.env.now();
    const box = this.fieldVisible(field) ? this.target(field) : null;
    const placed = this.placed;
    if (box === null || placed === null || box.left !== placed.left || box.top !== placed.top) {
      this.update(true);
      return;
    }
    if (now - this.visibleSince < MIN_DISPLAY_MS || !this.buttonVisible(true)) {
      return;
    }
    if (now - this.lastSend < MIN_SEND_INTERVAL_MS) {
      return;
    }
    this.lastSend = now;
    this.hide();
    // the fill looks for the focused field: give it back the focus our button may have taken (keyboard)
    this.refocus(field);
    this.dismissed = true; // until the field is focused again
    this.env.send().catch(() => undefined);
  };
}
