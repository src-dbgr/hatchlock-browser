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
 *   `MIN_DISPLAY_MS` after the button last appeared, moved or changed (click timing).
 *
 * The page can still keep the button from working (availability) or make it appear when the user is about to
 * click elsewhere: the click then opens the Hatchlock popup, which shows what it would fill and where.
 */

import type { Anchor } from '../shared/messages';
import { loginFieldOf } from './fields';

/** The button's size in CSS pixels. */
export const BUTTON_SIZE = 22;
/** How long the button must have been in place, unchanged, before a click counts. */
export const MIN_DISPLAY_MS = 500;
/** At most one open request per this many milliseconds. */
export const MIN_SEND_INTERVAL_MS = 1000;
/** Fields smaller than this (CSS pixels) are not offered. */
const MIN_FIELD = 8;

export interface InlineEnv {
  readonly win: Window & typeof globalThis;
  readonly doc: Document;
  /** Asks the background to open the extension's UI. */
  send(anchor: Anchor | null): Promise<unknown>;
  now(): number;
  /** Whether the browser generated the event (tests replace it: jsdom cannot make a trusted event). */
  readonly isTrusted?: ((event: Event) => boolean) | undefined;
}

const LABEL = 'Hatchlock: choose a login to fill';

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
button:focus-visible { outline: 2px solid #3fb6a5; outline-offset: 2px; }
svg { width: 14px; height: 14px; pointer-events: none; fill: currentColor; }
`;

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
  /** Every host we made, also the ones already taken away (their late `toggle` events are ours). */
  private readonly ours = new WeakSet<Element>();
  private lastSend = Number.NEGATIVE_INFINITY;
  private ioVisible = false;
  private mutations: MutationObserver | null = null;
  private children: MutationObserver | null = null;
  private intersections: IntersectionObserver | null = null;
  private running = false;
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
    doc.addEventListener('focusin', this.onFocusIn, true);
    doc.addEventListener('focusout', this.onFocusOut, true);
    doc.addEventListener('keydown', this.onKeyDown, true);
    doc.addEventListener('toggle', this.onToggleElsewhere, true);
    doc.addEventListener('fullscreenchange', this.onLayout, true);
    doc.addEventListener('visibilitychange', this.onVisibility, true);
    win.addEventListener('scroll', this.onLayout, { capture: true, passive: true });
    win.addEventListener('resize', this.onLayout, { passive: true });
    const active = doc.activeElement;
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
    doc.removeEventListener('focusin', this.onFocusIn, true);
    doc.removeEventListener('focusout', this.onFocusOut, true);
    doc.removeEventListener('keydown', this.onKeyDown, true);
    doc.removeEventListener('toggle', this.onToggleElsewhere, true);
    doc.removeEventListener('fullscreenchange', this.onLayout, true);
    doc.removeEventListener('visibilitychange', this.onVisibility, true);
    win.removeEventListener('scroll', this.onLayout, { capture: true });
    win.removeEventListener('resize', this.onLayout);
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

  private readonly onVisibility = (): void => {
    if (this.env.doc.visibilityState !== 'visible') {
      this.hide();
    }
  };

  /** Gives the field the focus back without that counting as the user focusing it again. */
  private refocus(field: HTMLInputElement): void {
    if (this.env.doc.activeElement === field) {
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
    const host = doc.createElement('div');
    host.setAttribute('popover', 'manual');
    const root = host.attachShadow({ mode: 'closed' });
    this.positionSheet = this.styles(root);
    const button = doc.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', LABEL);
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
    doc.documentElement.append(host);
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
    this.mutations.observe(doc.documentElement, { attributes: true, subtree: true,
      attributeFilter: ['style', 'class', 'hidden', 'open', 'popover', 'inert', 'dir'] });
    this.children = new win.MutationObserver((records) => {
      this.onMutations(records);
    });
    this.children.observe(doc.documentElement, { childList: true });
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
    }
    if (!this.buttonVisible(false)) {
      this.hide();
    }
  }

  private hide(): void {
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
        if (host.matches(':popover-open')) {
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
      const base = doc.createElement('style');
      base.textContent = STYLE;
      const pos = doc.createElement('style');
      pos.textContent = position(0, 0);
      root.append(base, pos);
      return { set: (left, top) => {
        pos.textContent = position(left, top);
      } };
    }
  }

  private icon(): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = this.env.doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = this.env.doc.createElementNS(ns, 'path');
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
      if (target === doc.documentElement || target === doc.body
        || (target instanceof this.env.win.Node && this.field !== null && target.contains(this.field))) {
        restart = true;
      } else if (target instanceof this.env.win.Element && this.placed !== null
        && intersects(this.placed, target.getBoundingClientRect())) {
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
    if (node.parentElement !== null) {
      return node.parentElement;
    }
    const root = node.getRootNode();
    return root instanceof this.env.win.ShadowRoot ? root.host : null;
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
    let reachedRoot = false;
    for (let node: Element | null = field; node !== null; node = this.parentOf(node)) {
      const style = win.getComputedStyle(node);
      if (style.display === 'none' || Number.parseFloat(style.opacity) !== 1 || !unaltered(style)) {
        return false;
      }
      if (node.parentElement === null && node !== doc.documentElement) {
        const root = node.getRootNode();
        if (root instanceof win.ShadowRoot) {
          hosts.add(root.host);
        }
      }
      reachedRoot = node === doc.documentElement;
    }
    if (!reachedRoot || typeof doc.elementsFromPoint !== 'function') {
      return false;
    }
    // on top at its centre: the field, or the shadow host it is in (elementsFromPoint retargets to the document)
    const top = doc.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).find((el) => el !== this.host);
    return top !== undefined && (top === field || hosts.has(top));
  }

  /**
   * The button: our host, in the top layer, where we put it, plain (no opacity, transform, filter, clip …) and on
   * top; `html` plain as well; no other top-layer element over it; with `forClick` also reported visible by
   * IntersectionObserver v2 where the browser has it.
   */
  private buttonVisible(forClick: boolean): boolean {
    const { win, doc } = this.env;
    const host = this.host;
    const placed = this.placed;
    if (host === null || placed === null || !host.isConnected || host.parentNode !== doc.documentElement
      || host.getAttribute('popover') !== 'manual' || host.attributes.length !== 1) {
      return false;
    }
    try {
      if (!host.matches(':popover-open')) {
        return false;
      }
    } catch {
      // a selector this engine does not know (jsdom): the popover API itself was required by start()
    }
    for (const node of [host, doc.documentElement]) {
      const style = win.getComputedStyle(node);
      if (style.display === 'none' || style.visibility !== 'visible' || Number.parseFloat(style.opacity) !== 1
        || !plain(style) || (node === host && style.pointerEvents === 'none')) {
        return false;
      }
    }
    const r = host.getBoundingClientRect();
    if (Math.abs(r.left - placed.left) > 1 || Math.abs(r.top - placed.top) > 1
      || Math.abs(r.width - BUTTON_SIZE) > 1 || Math.abs(r.height - BUTTON_SIZE) > 1
      || r.left < 0 || r.top < 0 || r.right > win.innerWidth || r.bottom > win.innerHeight) {
      return false;
    }
    if (typeof doc.elementsFromPoint !== 'function') {
      return false;
    }
    const inset = 3;
    const points: [number, number][] = [[r.left + r.width / 2, r.top + r.height / 2], [r.left + inset, r.top + inset],
      [r.right - inset, r.top + inset], [r.left + inset, r.bottom - inset], [r.right - inset, r.bottom - inset]];
    for (const [x, y] of points) {
      if (doc.elementsFromPoint(x, y)[0] !== host) {
        return false;
      }
    }
    if (this.coveredInTopLayer(host, r)) {
      return false;
    }
    return !forClick || !this.hasV2 || this.ioVisible;
  }

  /**
   * Content outside the top layer cannot paint over the button; another top-layer element can, even one that takes
   * no pointer events (and so is not seen by elementsFromPoint), or through its `::backdrop`.
   */
  private coveredInTopLayer(host: HTMLElement, r: DOMRect): boolean {
    const { win, doc } = this.env;
    for (const selector of [':popover-open', 'dialog:modal', ':fullscreen']) {
      let found: Element[];
      try {
        found = Array.from(doc.querySelectorAll(selector));
      } catch {
        continue; // a selector this engine does not know has no such elements
      }
      for (const other of found) {
        if (other === host) {
          continue;
        }
        if (selector !== ':popover-open' || intersects(r, other.getBoundingClientRect())
          || backdropPaints(win.getComputedStyle(other, '::backdrop'))) {
          return true;
        }
      }
    }
    return false;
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
    const anchor = this.anchor(field);
    this.hide();
    // the fill looks for the focused field: give it back the focus our button may have taken (keyboard)
    this.refocus(field);
    this.dismissed = true; // until the field is focused again
    this.env.send(anchor).catch(() => undefined);
  };

  /** The field's lower left corner in screen coordinates (approximate: the browser's toolbars are estimated). */
  private anchor(field: HTMLInputElement): Anchor | null {
    const { win } = this.env;
    const r = field.getBoundingClientRect();
    const chrome = Math.max(0, win.outerHeight - win.innerHeight);
    const x = Math.round(win.screenX + r.left);
    const y = Math.round(win.screenY + chrome + r.bottom);
    return Number.isSafeInteger(x) && Number.isSafeInteger(y) && Math.abs(x) <= 100_000 && Math.abs(y) <= 100_000
      ? { x, y } : null;
  }
}
