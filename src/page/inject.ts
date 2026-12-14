/**
 * The functions the background injects with `scripting.executeScript` into the active tab (concept 7.1 to 7.3, 6.6):
 * the probes, and the fill into the top document or into the one frame the view chose. They run in the extension's isolated world, so the page cannot change the prototypes they
 * see; they still never use a named property of a form or of the document (DOM clobbering), only accessors and
 * methods taken from the prototypes and called with `.call`.
 *
 * Both functions must be self-contained: the browser serialises them, so they may not use anything from outside
 * their own body (no imports, no module-level helpers).
 */

/** The probe: the origin of the document as the browser enforces it (`"null"` for an opaque origin). */
export function probeOrigin(): string {
  return self.origin;
}

/** What the probe of every frame (`probeFrame`) reports about one document. */
export interface FrameProbe {
  /** `self.origin`: the origin the browser enforces for the document (`"null"` for an opaque one). */
  readonly origin: string;
  /** The document is the tab's top-level document. */
  readonly top: boolean;
  /**
   * The document may be filled as a frame: its address is http or https with exactly the origin the browser
   * enforces (never about:blank, about:srcdoc, data: or blob:, whose content another document wrote), and it does
   * not sit in an `<iframe sandbox>` that it can see. An opaque origin (`"null"`) is never its own.
   */
  readonly own: boolean;
  /** The document's focused element is a text, email, tel or password field. */
  readonly focused: boolean;
  /** The document has a password field (a hint for choosing the frame; the fill's own checks decide). */
  readonly login: boolean;
  /**
   * The document is a direct child of the top document (`parent === top`, a comparison that works across origins).
   * Only such a frame is filled: deeper down, a sandbox an intermediate frame set is invisible.
   */
  readonly child: boolean;
  /** The browser has IntersectionObserver v2, so the fill sees what the embedding page paints over the frame. */
  readonly v2: boolean;
}

/**
 * The probe of every frame the extension may reach (concept 6.6). It only describes the document; which frame is
 * filled, and for which origin, the background decides, and the fill checks everything again in the document.
 */
export function probeFrame(): FrameProbe {
  const D = Document.prototype;
  const getterOf = (target: object, name: string): ((this: unknown) => unknown) | undefined => {
    for (let o: object | null = target; o !== null; o = Object.getPrototypeOf(o) as object | null) {
      const d = Object.getOwnPropertyDescriptor(o, name);
      if (d !== undefined) {
        return d.get;
      }
    }
    return undefined;
  };
  const origin = self.origin;
  const top = globalThis.top === globalThis.self;
  let own: boolean;
  try {
    const url = new URL(String(getterOf(D, 'URL')?.call(document)));
    const owner = (globalThis as { frameElement?: Element | null }).frameElement ?? null;
    own = origin !== 'null' && (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin
      && (owner === null || !Element.prototype.hasAttribute.call(owner, 'sandbox'));
  } catch {
    own = false;
  }
  const typeOf = getterOf(HTMLInputElement.prototype, 'type');
  const typeOfInput = (el: HTMLInputElement): string => {
    const value = typeOf?.call(el);
    return typeof value === 'string' ? value.toLowerCase() : '';
  };
  const active = getterOf(D, 'activeElement')?.call(document);
  const focused = active instanceof HTMLInputElement && ['text', 'email', 'tel', 'password']
    .includes(typeOfInput(active));
  const inputs = Array.from(D.querySelectorAll.call(document, 'input') as NodeListOf<HTMLInputElement>);
  const login = inputs.some((el) => typeOfInput(el) === 'password');
  const child = !top && globalThis.parent === globalThis.top;
  const entry = (globalThis as { IntersectionObserverEntry?: { prototype: object } }).IntersectionObserverEntry;
  const v2 = globalThis.IntersectionObserver !== undefined && entry !== undefined && 'isVisible' in entry.prototype;
  return { origin, top, own, focused, login, child, v2 };
}

/**
 * Run in the top document: whether it may hold a sandboxed frame (concept 6.6). A frame of another origin cannot
 * see the `<iframe sandbox="allow-same-origin …">` it sits in (its `frameElement` is null), and such a sandbox turns
 * off the embedded site's own defences (frame busting); so a frame of another origin is filled only while the top
 * document has no `<iframe>` with a `sandbox` attribute, shadow trees included (closed ones through the browser's
 * extension API). If the frames found are fewer than the document's child browsing contexts (`window.length`), one
 * is hidden from this search: counted as sandboxed. Anything that throws counts as sandboxed.
 */
export function topHasSandboxedFrames(): boolean {
  try {
    const getterOf = (target: object, name: string): ((this: unknown) => unknown) | undefined => {
      for (let o: object | null = target; o !== null; o = Object.getPrototypeOf(o) as object | null) {
        const d = Object.getOwnPropertyDescriptor(o, name);
        if (d !== undefined) {
          return d.get;
        }
      }
      return undefined;
    };
    if (globalThis.top !== globalThis.self) {
      return true;
    }
    const domApi = (globalThis as unknown as {
      chrome?: { dom?: { openOrClosedShadowRoot?: (e: HTMLElement) => ShadowRoot | null } };
    }).chrome?.dom;
    const shadowRootOf = (host: Element): ShadowRoot | null => {
      if (typeof domApi?.openOrClosedShadowRoot === 'function') {
        return host instanceof HTMLElement ? domApi.openOrClosedShadowRoot(host) : host.shadowRoot;
      }
      const firefox = (host as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot;
      return firefox ?? host.shadowRoot;
    };
    const localNameOf = getterOf(Element.prototype, 'localName');
    const hasAttribute = Element.prototype.hasAttribute;
    let frames = 0;
    let sandboxed = false;
    const visit = (all: ArrayLike<Element>): void => {
      for (const el of Array.from(all)) {
        const name = localNameOf?.call(el);
        if (name === 'iframe' || name === 'frame') {
          frames += 1;
          if (hasAttribute.call(el, 'sandbox')) {
            sandboxed = true;
          }
        }
        const root = shadowRootOf(el);
        if (root !== null) {
          visit(DocumentFragment.prototype.querySelectorAll.call(root, '*'));
        }
      }
    };
    visit(Document.prototype.querySelectorAll.call(document, '*'));
    const length = Number(getterOf(globalThis, 'length')?.call(globalThis));
    return sandboxed || !Number.isFinite(length) || frames < length;
  } catch {
    return true;
  }
}

/**
 * `login`: username and password of a login form; `code`: a one-time-code field; `save`: read the username and the
 * password the user typed into the visible form (concept 9, only with `write` false); `new`: the new-password field
 * of a sign-up or change-password form, and its confirmation (generate and fill); `forms`: only tell whether the page
 * has a payment or an address form (never writes); `card`, `identity`: the fields of that form (concept 5.7).
 */
export type FillMode = 'login' | 'code' | 'save' | 'new' | 'forms' | 'card' | 'identity';

export type FillResult =
  | {
    readonly ok: true; readonly username: boolean; readonly password: boolean; readonly code: boolean;
    /** `save`: what the form holds at the click (plain strings: the page's own values). */
    readonly values?: { readonly username: string; readonly password: string };
    /** `new`: the value of the form's visible username or email field, as a suggestion for the popup. */
    readonly suggestion?: string;
    /** `card`, `identity`: the parts (autocomplete tokens) the checked fields need, each once. */
    readonly parts?: readonly string[];
    /**
     * `card`, `identity`: the checked targets (`part@index` of the field among the page's fields), which the write
     * pass must find again exactly.
     */
    readonly targets?: readonly string[];
    /**
     * `forms`: whether the page has a visible payment form, and an address or contact form, and the parts the form a
     * fill would take (the focused field's, else the only one) would receive.
     */
    readonly forms?: { readonly card: boolean; readonly identity: boolean; readonly cardParts: readonly string[];
      readonly identityParts: readonly string[] };
  }
  | {
    readonly ok: false; readonly reason: 'PAGE_CHANGED' | 'NOT_TOP' | 'FRAME_REFUSED' | 'NO_FORM' | 'NO_CODE_FIELD' | 'FORM_HIDDEN'
      | 'NO_NEW_PASSWORD_FIELD' | 'PASSWORD_MISMATCH' | 'EMPTY_PASSWORD' | 'NO_FORM_FIELDS' | 'NOT_SECURE';
  };

/**
 * Finds the login form (or the one-time-code field), checks every target field, and only if all of them pass and
 * `write` is true writes the values and then dispatches `input` and `change` on each. It never submits.
 *
 * With `write` false it only checks (the background asks before it requests any secret, so a page without a
 * usable form costs nothing of the app's budget). Values are passed as arguments and dropped after the write.
 *
 * @param expectedOrigin the origin the probe reported; any other `self.origin` aborts (navigation, swapped document)
 * @param mode `login`: username and password; `code`: a field marked `autocomplete="one-time-code"`
 * @param first the username (login) or the code (code)
 * @param second the password (login; empty for code)
 * @param values `card`, `identity`: the value of each part the app gave (only parts the check asked for)
 * @param expected `card`, `identity` with `write`: the targets of the check pass; any other set writes nothing
 * @param frame the background chose a frame (concept 6.6): the document must be a direct child of the top one, and
 *   its own (an http or https address of exactly its origin, no `<iframe sandbox>` it can see); `cross`, a frame of
 *   another origin than the top page, also needs IntersectionObserver v2; false: it must be the top document
 */
export async function fillPage(expectedOrigin: string, mode: FillMode, write: boolean, first: string,
  second: string, values: Readonly<Record<string, string>> = {},
  expected: readonly string[] = [], frame: false | 'same' | 'cross' = false): Promise<FillResult> {
  // -------- accessors and methods from the prototypes, never from the page's objects
  const proto = (target: object, name: string): PropertyDescriptor => {
    let o: object | null = target;
    while (o !== null) {
      const d = Object.getOwnPropertyDescriptor(o, name);
      if (d !== undefined) {
        return d;
      }
      o = Object.getPrototypeOf(o) as object | null;
    }
    throw new Error('missing ' + name);
  };
  const getter = (target: object, name: string): (this: unknown) => unknown => {
    const g = proto(target, name).get;
    if (g === undefined) {
      throw new Error('no getter ' + name);
    }
    return g;
  };
  const D = Document.prototype;
  const E = Element.prototype;
  const N = Node.prototype;
  const I = HTMLInputElement.prototype;
  const qsa = D.querySelectorAll;
  const getAttribute = E.getAttribute;
  const getRect = E.getBoundingClientRect;
  const compare = N.compareDocumentPosition;
  const contains = N.contains;
  const dispatch = EventTarget.prototype.dispatchEvent;
  const elementsFromPoint = (D as Partial<Document>).elementsFromPoint;
  const activeElementOf = getter(D, 'activeElement');
  const isConnectedOf = getter(N, 'isConnected');
  const parentElementOf = getter(N, 'parentElement');
  const parentNodeOf = getter(N, 'parentNode');
  const assignedSlotOf = getter(E, 'assignedSlot');
  const hostOf = getter(ShadowRoot.prototype, 'host');
  const localNameOf = getter(E, 'localName');
  const typeOf = getter(I, 'type');
  const formOf = getter(I, 'form');
  const disabledOf = getter(I, 'disabled');
  const readOnlyOf = getter(I, 'readOnly');
  const nameOf = getter(I, 'name');
  const idOf = getter(E, 'id');
  const setValue = proto(I, 'value').set;
  const getValue = proto(I, 'value').get;
  const SE = HTMLSelectElement.prototype;
  const TA = HTMLTextAreaElement.prototype;
  const OP = HTMLOptionElement.prototype;
  const selectDisabledOf = getter(SE, 'disabled');
  const selectFormOf = getter(SE, 'form');
  const areaFormOf = getter(TA, 'form');
  const areaDisabledOf = getter(TA, 'disabled');
  const areaReadOnlyOf = getter(TA, 'readOnly');
  const setSelectValue = proto(SE, 'value').set;
  const setAreaValue = proto(TA, 'value').set;
  const optionValueOf = getter(OP, 'value');
  const optionTextOf = getter(OP, 'text');
  const optionDisabledOf = getter(OP, 'disabled');
  const maxLengthOf = getter(I, 'maxLength');
  const elementQsa = E.querySelectorAll;
  const hasAttribute = E.hasAttribute;
  const urlOf = getter(D, 'URL');
  const computed = globalThis.getComputedStyle;
  const doc = document;
  // a closed shadow root is reached through the browser's extension API: Chrome `chrome.dom`, Firefox
  // `openOrClosedShadowRoot` (only in the isolated world); `shadowRoot` (open roots) otherwise
  const domApi = (globalThis as unknown as {
    chrome?: { dom?: { openOrClosedShadowRoot?: (e: HTMLElement) => ShadowRoot | null } };
  }).chrome?.dom;
  const shadowRootOf = (host: Element): ShadowRoot | null => {
    try {
      if (typeof domApi?.openOrClosedShadowRoot === 'function') {
        return host instanceof HTMLElement ? domApi.openOrClosedShadowRoot(host) : host.shadowRoot;
      }
      const firefox = (host as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot;
      return firefox ?? host.shadowRoot;
    } catch {
      return null;
    }
  };

  /**
   * A frame is filled only as a document of its own (concept 6.6): an http or https address with exactly the origin
   * the browser enforces (not about:blank, about:srcdoc, data: or blob:, whose content another document wrote), and
   * not in an `<iframe sandbox>` whose element it can see. An opaque origin never gets here (`"null"` above).
   */
  const frameRefused = (): boolean => {
    try {
      const url = new URL(String(urlOf.call(doc)));
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== self.origin) {
        return true;
      }
      if (globalThis.parent !== globalThis.top) {
        return true; // only a direct child of the top document
      }
      const owner = (globalThis as { frameElement?: Element | null }).frameElement ?? null;
      return owner !== null && hasAttribute.call(owner, 'sandbox');
    } catch {
      return true;
    }
  };

  // -------- the document must still be the one the probe saw: the top one, or the frame the background chose
  if (self.origin === 'null' || self.origin !== expectedOrigin) {
    return { ok: false, reason: 'PAGE_CHANGED' };
  }
  if ((globalThis.top === globalThis.self) === (frame !== false)) {
    return { ok: false, reason: 'NOT_TOP' };
  }
  if (frame !== false && frameRefused()) {
    return { ok: false, reason: 'FRAME_REFUSED' };
  }
  if (setValue === undefined || getValue === undefined || typeof elementsFromPoint !== 'function') {
    return { ok: false, reason: 'FORM_HIDDEN' }; // fail closed where a check cannot run
  }

  // IntersectionObserver v2 (Chromium) computes occlusion by any content, including overlays that take no pointer
  // events; without it (Firefox) the stricter heuristics below run as well
  const Observer = globalThis.IntersectionObserver as typeof IntersectionObserver | undefined;
  const entryProto = (globalThis as { IntersectionObserverEntry?: { prototype: object } }).IntersectionObserverEntry;
  const hasV2 = Observer !== undefined && entryProto !== undefined && 'isVisible' in entryProto.prototype;
  // a frame of another origin: without v2 the embedding page could hide or cover the frame unseen (concept 6.6)
  if (frame === 'cross' && !hasV2) {
    return { ok: false, reason: 'FRAME_REFUSED' };
  }

  const inputs: HTMLInputElement[] = Array.from(qsa.call(doc, 'input') as NodeListOf<HTMLInputElement>);
  const type = (el: HTMLInputElement): string => String(typeOf.call(el)).toLowerCase();
  const tokens = (el: HTMLInputElement): string[] =>
    String(getAttribute.call(el, 'autocomplete') ?? '').toLowerCase().split(/\s+/);
  const isCodeField = (el: HTMLInputElement): boolean => tokens(el).includes('one-time-code')
    && ['text', 'tel', 'number', 'password'].includes(type(el));
  const isNewPassword = (el: HTMLInputElement): boolean => tokens(el).includes('new-password');
  const isPassword = (el: HTMLInputElement): boolean => type(el) === 'password' && !isCodeField(el)
    && !isNewPassword(el);
  const isUsername = (el: HTMLInputElement): boolean => ['text', 'email', 'tel'].includes(type(el))
    && !isCodeField(el);
  /** A text field that says it takes a login name (for a focused field without a password field after it). */
  const looksLikeUsername = (el: HTMLInputElement): boolean => {
    const t = tokens(el);
    return type(el) === 'email' || t.includes('username') || t.includes('email')
      || /user|login|e-?mail|account|ident/i.test(`${String(nameOf.call(el))} ${String(idOf.call(el))}`);
  };

  /**
   * The parent in the flat tree (what is rendered): a slotted element's slot, else its parent element, else, at
   * the top of a shadow tree, the shadow root's host. A slot of a closed shadow root is found through the root.
   */
  const flatParent = (node: Element): Element | null => {
    const slot = assignedSlotOf.call(node) as HTMLSlotElement | null;
    if (slot !== null) {
      return slot;
    }
    const parent = parentElementOf.call(node) as Element | null;
    if (parent !== null) {
      const root = shadowRootOf(parent);
      if (root !== null) {
        // the node is a child of a shadow host: it is rendered only where a slot of that root takes it
        for (const candidate of Array.from(root.querySelectorAll('slot'))) {
          if (candidate.assignedElements({ flatten: false }).includes(node)) {
            return candidate;
          }
        }
        return null; // not slotted: not rendered at all
      }
      return parent;
    }
    const parentNode = parentNodeOf.call(node) as Node | null;
    return parentNode instanceof ShadowRoot ? hostOf.call(parentNode) as Element : null;
  };

  /** No computed style that can hide or fade an element without opacity: filters, clipping, masks, blending. */
  const unaltered = (style: CSSStyleDeclaration): boolean => {
    const get = (name: string): string => style.getPropertyValue(name).trim();
    const none = (name: string): boolean => {
      const value = get(name);
      return value === '' || value === 'none';
    };
    const blend = get('mix-blend-mode');
    return none('filter') && none('backdrop-filter') && none('clip-path') && none('mask-image')
      && none('-webkit-mask-image') && (blend === '' || blend === 'normal') && get('content-visibility') !== 'hidden';
  };

  const REPLACED = new Set(['img', 'canvas', 'video', 'svg', 'iframe', 'object', 'embed', 'picture']);
  /** Whether an element paints something over what lies under it (a colour, an image, replaced content). */
  const paints = (el: Element, style: CSSStyleDeclaration): boolean => {
    if (REPLACED.has(String(localNameOf.call(el)))) {
      return true;
    }
    if (style.backgroundImage !== '' && style.backgroundImage !== 'none') {
      return true;
    }
    const color = style.backgroundColor.replace(/\s/g, '');
    if (color === '' || color === 'transparent') {
      return false;
    }
    const alpha = /^rgba\([^,]+,[^,]+,[^,]+,([^)]+)\)$/.exec(color);
    return alpha === null || Number.parseFloat(alpha[1] ?? '1') > 0;
  };

  /** The points that must all hit the field: its centre and a 3x3 grid inset from its edges. */
  const points = (r: DOMRect): [number, number][] => {
    const inset = Math.min(4, r.width / 4, r.height / 4);
    const xs = [r.left + inset, r.left + r.width / 2, r.right - inset];
    const ys = [r.top + inset, r.top + r.height / 2, r.bottom - inset];
    return xs.flatMap((x) => ys.map((y): [number, number] => [x, y]));
  };

  /**
   * Without IntersectionObserver v2: an element that takes no pointer events is invisible to elementsFromPoint, so
   * an overlay with `pointer-events: none` is looked for directly. Refused is any visible element outside the
   * field's flat-tree ancestors that paints (a background, an image, replaced content), covers one of the points
   * and may paint above the field (it follows the field in tree order, or it is positioned with a z-index that is
   * not negative). Limits: overlays inside shadow trees and pseudo-elements are not seen; text or borders alone
   * are not counted as covering; an element below the field in the stacking order may be counted (fails closed).
   */
  const overlaid = (el: HTMLElement, r: DOMRect, ancestors: ReadonlySet<Element>): boolean => {
    const hits = points(r);
    for (const other of Array.from<Element>(qsa.call(doc, '*'))) {
      if (other === el || ancestors.has(other) || contains.call(el, other)) {
        continue;
      }
      const o = getRect.call(other);
      if (o.width <= 0 || o.height <= 0 || !hits.some(([x, y]) => x >= o.left && x <= o.right && y >= o.top
        && y <= o.bottom)) {
        continue;
      }
      const style = computed(other);
      if (style.pointerEvents !== 'none' || style.display === 'none' || style.visibility !== 'visible'
        || Number.parseFloat(style.opacity) === 0 || !paints(other, style)) {
        continue;
      }
      const after = (compare.call(el, other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      const positioned = style.position !== 'static' && !(Number.parseInt(style.zIndex, 10) < 0);
      if (after || positioned) {
        return true;
      }
    }
    return false;
  };

  /** An input, a select or a textarea that is disabled or read-only (anything else counts as such). */
  const locked = (el: HTMLElement): boolean => {
    if (el instanceof HTMLInputElement) {
      return disabledOf.call(el) === true || readOnlyOf.call(el) === true;
    }
    if (el instanceof HTMLSelectElement) {
      return selectDisabledOf.call(el) === true;
    }
    if (el instanceof HTMLTextAreaElement) {
      return areaDisabledOf.call(el) === true || areaReadOnlyOf.call(el) === true;
    }
    return true;
  };

  /** 7.3: enabled, writable, connected, in the viewport, 8x8 at least, visible, opaque up to the root, on top. */
  const usable = (el: HTMLElement): boolean => {
    if (locked(el) || isConnectedOf.call(el) !== true) {
      return false;
    }
    const r = getRect.call(el);
    const width = globalThis.innerWidth;
    const height = globalThis.innerHeight;
    if (r.width < 8 || r.height < 8 || r.left < 0 || r.top < 0 || r.right > width || r.bottom > height) {
      return false;
    }
    if (computed(el).visibility !== 'visible') {
      return false;
    }
    // the field and every ancestor in the flat tree, html and body included
    const ancestors = new Set<Element>();
    let reachedRoot = false;
    for (let node: Element | null = el; node !== null; node = flatParent(node)) {
      const style = computed(node);
      if (style.display === 'none' || Number.parseFloat(style.opacity) !== 1 || !unaltered(style)) {
        return false;
      }
      ancestors.add(node);
      reachedRoot = node === doc.documentElement;
    }
    if (!reachedRoot) {
      return false; // not rendered (an unslotted child of a shadow host)
    }
    // the field is the topmost element at every point
    for (const [x, y] of points(r)) {
      if (elementsFromPoint.call(doc, x, y)[0] !== el) {
        return false;
      }
    }
    return hasV2 || !overlaid(el, r, ancestors);
  };

  // -------- the targets
  const focused = activeElementOf.call(doc);
  const focusedInput = focused instanceof HTMLInputElement ? focused : null;
  let targets: HTMLElement[];
  /** `card`, `identity`: each target field and the part it takes. */
  let formTargets: { readonly el: HTMLElement; readonly part: string; readonly index: number }[] = [];
  let userField: HTMLInputElement | null = null;
  let passField: HTMLInputElement | null = null;
  let codeField: HTMLInputElement | null = null;
  /** `new`: the new password and its confirmation (one or two fields), all written with the same value. */
  let newFields: HTMLInputElement[] = [];
  let savedPassword = '';
  const valueOf = (el: HTMLInputElement): string => String(getValue.call(el));

  if (mode === 'forms' || mode === 'card' || mode === 'identity') {
    if (mode === 'forms' && write) {
      return { ok: false, reason: 'NO_FORM' }; // looking never writes
    }
    if (mode === 'card' && !expectedOrigin.startsWith('https:')) {
      return { ok: false, reason: 'NOT_SECURE' }; // a card only on an https page
    }
    // ---- the fields of payment and address forms, by their autocomplete tokens (concept 5.7, 7.3)
    const CARD = new Set(['cc-name', 'cc-given-name', 'cc-family-name', 'cc-number', 'cc-exp', 'cc-exp-month',
      'cc-exp-year', 'cc-csc', 'cc-type']);
    const IDENTITY = new Set(['name', 'given-name', 'family-name', 'email', 'tel', 'organization', 'street-address',
      'address-line1', 'address-line2', 'address-line3', 'address-level2', 'address-level1', 'postal-code',
      'country-name', 'bday', 'bday-day', 'bday-month', 'bday-year']);
    /** Plain names of a field without a token (its name or id, letters and digits only, lower case). */
    const NAMED: Readonly<Record<string, string>> = {
      email: 'email', emailaddress: 'email', mail: 'email',
      firstname: 'given-name', givenname: 'given-name', fname: 'given-name', vorname: 'given-name',
      lastname: 'family-name', surname: 'family-name', familyname: 'family-name', lname: 'family-name',
      nachname: 'family-name', fullname: 'name',
      phone: 'tel', phonenumber: 'tel', telephone: 'tel', tel: 'tel', telefon: 'tel', mobile: 'tel',
      zip: 'postal-code', zipcode: 'postal-code', postcode: 'postal-code', postalcode: 'postal-code', plz: 'postal-code',
      city: 'address-level2', town: 'address-level2', ort: 'address-level2', stadt: 'address-level2',
      company: 'organization', organization: 'organization', organisation: 'organization', firma: 'organization',
      street: 'address-line1', strasse: 'address-line1', address1: 'address-line1', addressline1: 'address-line1',
      address2: 'address-line2', addressline2: 'address-line2',
      country: 'country-name',
    };
    /** Which element types a part may go into (a card's number and code only into inputs that take text). */
    const fits = (el: HTMLElement, part: string): boolean => {
      if (el instanceof HTMLSelectElement) {
        return ['cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-type', 'address-level1', 'address-level2', 'country-name',
          'bday-day', 'bday-month', 'bday-year'].includes(part);
      }
      if (el instanceof HTMLTextAreaElement) {
        return part === 'street-address';
      }
      if (!(el instanceof HTMLInputElement)) {
        return false;
      }
      const t = type(el);
      switch (part) {
        case 'cc-csc':
          return ['text', 'tel', 'number', 'password'].includes(t); // a code field may hide what is typed
        case 'cc-number':
        case 'cc-exp-month':
        case 'cc-exp-year':
        case 'bday-day':
        case 'bday-month':
        case 'bday-year':
        case 'postal-code':
          return ['text', 'tel', 'number'].includes(t);
        case 'cc-exp':
          return ['text', 'tel', 'month'].includes(t);
        case 'bday':
          return t === 'date'; // a text field of a birth date has a format of its own: left alone
        case 'email':
          return ['email', 'text'].includes(t);
        case 'tel':
          return ['tel', 'text'].includes(t);
        default:
          return t === 'text';
      }
    };
    /** The part a field takes, its group (form, section, shipping or billing), or null. */
    const fieldOf = (el: HTMLElement): { part: string; card: boolean; group: string } | null => {
      const list = String(getAttribute.call(el, 'autocomplete') ?? '').toLowerCase().trim().split(/\s+/)
        .filter((x) => x !== '');
      const section = list.find((x) => x.startsWith('section-')) ?? '';
      const shipping = list.find((x) => x === 'shipping' || x === 'billing') ?? '';
      let token = list[list.length - 1] ?? '';
      if (token === 'country') {
        token = 'country-name';
      }
      let part: string | null = CARD.has(token) || IDENTITY.has(token) ? token : null;
      if (part === null && (list.length === 0 || token === 'on' || token === 'off')) {
        // no token: a name or an id that names the field plainly, identities only, never a card's field
        const plain = (v: unknown): string => (typeof v === 'string' ? v : '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const byName = el instanceof HTMLInputElement || el instanceof HTMLSelectElement
          ? NAMED[plain(getAttribute.call(el, 'name'))] ?? NAMED[plain(idOf.call(el))] : undefined;
        part = byName ?? (el instanceof HTMLInputElement && type(el) === 'email' ? 'email' : null);
      }
      if (part === null || !fits(el, part)) {
        return null;
      }
      const form = el instanceof HTMLInputElement ? formOf.call(el)
        : el instanceof HTMLSelectElement ? selectFormOf.call(el) : areaFormOf.call(el);
      const formIndex = form === null ? -1 : forms.indexOf(form as HTMLFormElement);
      return { part, card: CARD.has(part), group: `${formIndex}|${section}|${shipping}` };
    };
    const NONE = { card: false, identity: false, cardParts: [], identityParts: [] };
    // a page this large is not searched (the checks of every field would take too long): nothing is offered
    const all = Array.from(qsa.call(doc, 'input, select, textarea') as NodeListOf<HTMLElement>);
    if (all.length > 300 || qsa.call(doc, '*').length > 20000) {
      return mode === 'forms' ? { ok: true, username: false, password: false, code: false, forms: NONE }
        : { ok: false, reason: 'NO_FORM_FIELDS' };
    }
    const forms: HTMLFormElement[] = Array.from(qsa.call(doc, 'form') as NodeListOf<HTMLFormElement>);
    const fields = all
      .map((el, index) => ({ el, index, field: fieldOf(el) }))
      .filter((x): x is { el: HTMLElement; index: number; field: { part: string; card: boolean; group: string } } =>
        x.field !== null);
    /** A colour as [r, g, b, alpha]; null if it does not parse. */
    const rgba = (value: string): number[] | null => {
      const m = /^rgba?\(([^)]+)\)$/.exec(value.replace(/\s/g, ''));
      const parts = m?.[1]?.split(',').map(Number) ?? [];
      return parts.length < 3 || parts.some(Number.isNaN) ? null : [...parts.slice(0, 3), parts[3] ?? 1];
    };
    /** Against disguised fields: 16x16 at least, and a text colour that is not transparent nor the background's. */
    const plain = (el: HTMLElement): boolean => {
      const r = getRect.call(el);
      if (r.width < 16 || r.height < 16) {
        return false;
      }
      const style = computed(el);
      const color = rgba(style.color);
      const background = rgba(style.backgroundColor);
      if (color !== null && color[3] === 0) {
        return false;
      }
      return color === null || background === null || background[3] === 0
        || color.slice(0, 3).join() !== background.slice(0, 3).join();
    };
    const visible = fields.filter((x) => usable(x.el) && plain(x.el));
    /**
     * A group is a payment form with any card field, an address or contact form with two parts of an identity; a
     * field less than half as high as the group's tallest is no target (a disguised one).
     */
    const groupsOf = (card: boolean): Map<string, { el: HTMLElement; part: string; index: number }[]> => {
      const groups = new Map<string, { el: HTMLElement; part: string; index: number }[]>();
      for (const x of visible) {
        if (x.field.card === card) {
          const list = groups.get(x.field.group) ?? [];
          list.push({ el: x.el, part: x.field.part, index: x.index });
          groups.set(x.field.group, list);
        }
      }
      for (const [key, list] of [...groups]) {
        const tallest = Math.max(...list.map((x) => getRect.call(x.el).height));
        const kept = list.filter((x) => getRect.call(x.el).height * 2 >= tallest);
        if (!card && new Set(kept.map((x) => x.part)).size < 2) {
          groups.delete(key); // an e-mail field alone (a login, a newsletter) is no address form
        } else {
          groups.set(key, kept);
        }
      }
      return groups;
    };
    const focusedField = focused instanceof HTMLElement ? fields.find((x) => x.el === focused) : undefined;
    /** The group a fill of this kind takes: the focused field's, else the only one; and how many there are. */
    const chosenOf = (card: boolean) => {
      const groups = groupsOf(card);
      const chosen = focusedField !== undefined && focusedField.field.card === card
        ? groups.get(focusedField.field.group) : groups.size === 1 ? [...groups.values()][0] : undefined;
      return { groups, chosen };
    };
    const partsOf = (list: readonly { part: string }[] | undefined): string[] =>
      [...new Set((list ?? []).map((x) => x.part))];
    if (mode === 'forms') {
      const cards = chosenOf(true);
      const identities = chosenOf(false);
      const secure = expectedOrigin.startsWith('https:');
      return { ok: true, username: false, password: false, code: false,
        forms: { card: secure && cards.groups.size > 0, identity: identities.groups.size > 0,
          cardParts: secure ? partsOf(cards.chosen) : [], identityParts: partsOf(identities.chosen) } };
    }
    const { groups, chosen } = chosenOf(mode === 'card');
    if (chosen === undefined || chosen.length === 0) {
      return { ok: false, reason: groups.size > 1 ? 'NO_FORM' : 'NO_FORM_FIELDS' };
    }
    formTargets = chosen;
    targets = chosen.map((x) => x.el);
    // the write pass writes only into exactly the targets the check pass found (concept 7.3)
    if (write && (expected.length !== chosen.length || chosen.some((x, i) => expected[i] !== `${x.part}@${x.index}`))) {
      return { ok: false, reason: 'PAGE_CHANGED' };
    }
  } else if (mode === 'save' || mode === 'new') {
    if (mode === 'save' && write) {
      return { ok: false, reason: 'NO_FORM' }; // reading never writes
    }
    // every visible password field (a login's, a new one, a confirmation), not a code field
    const anyPassword = (el: HTMLInputElement): boolean => type(el) === 'password' && !isCodeField(el);
    let scope: HTMLFormElement | null;
    if (focusedInput !== null && (anyPassword(focusedInput) || isUsername(focusedInput))) {
      scope = formOf.call(focusedInput) as HTMLFormElement | null;
    } else {
      const forms = new Set<HTMLFormElement | null>();
      for (const el of inputs) {
        if (anyPassword(el) && usable(el)) {
          forms.add(formOf.call(el) as HTMLFormElement | null);
        }
      }
      if (forms.size !== 1) {
        return { ok: false, reason: mode === 'new' ? 'NO_NEW_PASSWORD_FIELD' : 'NO_FORM' };
      }
      scope = [...forms][0] ?? null;
    }
    const inScope = inputs.filter((el) => formOf.call(el) === scope);
    const passwords = inScope.filter((el) => anyPassword(el) && usable(el));
    const marked = passwords.filter((el) => isNewPassword(el));
    /** The new password and its confirmation: marked `new-password`, else by count and name. */
    let fresh: HTMLInputElement[];
    if (marked.length > 0) {
      fresh = marked;
    } else {
      const nameAndId = (el: HTMLInputElement): string => `${String(nameOf.call(el))} ${String(idOf.call(el))}`;
      // a field named as the current password is never a new one: whole words of its name and id only (split on
      // anything that is not a letter and at camelCase), so "holder", "bold" or "preview" do not count
      const words = (el: HTMLInputElement): string[] => nameAndId(el).replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase().split(/[^a-z]+/).filter((w) => w !== '');
      const OLD = new Set(['old', 'current', 'cur', 'existing', 'prev', 'previous']);
      const old = (el: HTMLInputElement): boolean => words(el).some((w) => OLD.has(w));
      const named = (el: HTMLInputElement): boolean =>
        /new|confirm|regist|sign.?up|create|repeat|retype|verif|again/i.test(nameAndId(el));
      const notCurrent = passwords.filter((el) => !tokens(el).includes('current-password') && !old(el));
      // two fields without hints count as a password and its confirmation only if one is named so (a login form
      // with two password fields is not a sign-up); three are current, new and confirmation
      fresh = notCurrent.length === 2 && notCurrent.some(named) ? notCurrent
        : notCurrent.length === 3 ? notCurrent.slice(1)
          // a single field only if named as a new password (a confirmation alone is not one)
          : notCurrent.length === 1 && /new|regist|sign.?up|create/i.test(nameAndId(notCurrent[0]!)) ? notCurrent
            : [];
    }
    if (mode === 'new') {
      // a new-password field that is hidden or covered: nothing is filled (not even the visible one)
      if (inScope.some((el) => anyPassword(el) && isNewPassword(el) && !passwords.includes(el))) {
        return { ok: false, reason: 'FORM_HIDDEN' };
      }
      if (fresh.length < 1 || fresh.length > 2) {
        return { ok: false, reason: 'NO_NEW_PASSWORD_FIELD' };
      }
      newFields = fresh;
    } else {
      // the password the user typed: the only one, or the new one (its confirmation must hold the same)
      const chosen = passwords.length === 1 ? passwords : fresh;
      if (chosen.length < 1 || chosen.length > 2) {
        return { ok: false, reason: 'NO_FORM' };
      }
      const values = chosen.map(valueOf);
      if (values.some((v) => v !== values[0])) {
        return { ok: false, reason: 'PASSWORD_MISMATCH' };
      }
      savedPassword = values[0] ?? '';
      if (savedPassword === '') {
        return { ok: false, reason: 'EMPTY_PASSWORD' };
      }
      passField = chosen[0] ?? null;
      newFields = chosen;
    }
    const anchor = newFields[0] ?? passwords[0];
    if (focusedInput !== null && isUsername(focusedInput) && formOf.call(focusedInput) === scope) {
      userField = focusedInput;
    } else if (anchor !== undefined) {
      const before = inScope.filter((el) => isUsername(el) && usable(el)
        && (compare.call(el, anchor) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
      userField = before.filter(looksLikeUsername).pop() ?? before[before.length - 1] ?? null;
    }
    targets = [...(userField === null ? [] : [userField]), ...newFields];
  } else if (mode === 'code') {
    if (focusedInput !== null && isCodeField(focusedInput)) {
      codeField = focusedInput;
    } else {
      const fields = inputs.filter((el) => isCodeField(el) && usable(el));
      if (fields.length !== 1) {
        return { ok: false, reason: 'NO_CODE_FIELD' };
      }
      codeField = fields[0] ?? null;
    }
    targets = codeField === null ? [] : [codeField];
  } else {
    // a focused password field must be a login's (not new-password); a focused text field counts only if it is
    // followed by the form's password field or says it takes a login name (not a search or comment field)
    if (focusedInput !== null && type(focusedInput) === 'password' && !isPassword(focusedInput)) {
      return { ok: false, reason: 'NO_FORM' };
    }
    let focusedField: HTMLInputElement | null = null;
    if (focusedInput !== null && isPassword(focusedInput)) {
      focusedField = focusedInput;
    } else if (focusedInput !== null && isUsername(focusedInput)) {
      const f = focusedInput;
      const scopeOfFocus = formOf.call(f) as HTMLFormElement | null;
      const followed = inputs.some((el) => formOf.call(el) === scopeOfFocus && isPassword(el)
        && (compare.call(f, el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
      if (followed || looksLikeUsername(f)) {
        focusedField = f;
      }
    }
    // the focused field's form, else the single form (or the set of fields outside any form) with exactly one
    // visible password field; anything else asks the user to click into the username field first
    let scope: HTMLFormElement | null;
    if (focusedField !== null) {
      scope = formOf.call(focusedField) as HTMLFormElement | null;
    } else {
      const forms = new Set<HTMLFormElement | null>();
      for (const el of inputs) {
        if (isPassword(el) && usable(el)) {
          forms.add(formOf.call(el) as HTMLFormElement | null);
        }
      }
      if (forms.size !== 1) {
        return { ok: false, reason: 'NO_FORM' };
      }
      scope = [...forms][0] ?? null;
    }
    const inScope = inputs.filter((el) => formOf.call(el) === scope);
    // a form with a new password field is a sign-up or a change, never a login
    if (inScope.some((el) => type(el) === 'password' && isNewPassword(el) && usable(el))) {
      return { ok: false, reason: 'NO_FORM' };
    }
    // exactly one visible password field, on the focused path as well
    const passwords = inScope.filter((el) => isPassword(el) && (el === focusedField || usable(el)));
    if (passwords.length > 1) {
      return { ok: false, reason: 'NO_FORM' };
    }
    passField = passwords[0] ?? null;
    if (focusedField !== null && isUsername(focusedField)) {
      userField = focusedField;
    } else if (passField !== null) {
      const pass = passField;
      const before = inScope.filter((el) => isUsername(el) && usable(el)
        && (compare.call(el, pass) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
      userField = before[before.length - 1] ?? null;
    }
    if (passField === null && userField === null) {
      return { ok: false, reason: 'NO_FORM' };
    }
    targets = [userField, passField].filter((el): el is HTMLInputElement => el !== null);
  }

  /**
   * `card`, `identity` after every check passed: the parts the fields need (check), or the writes (each value in the
   * form its field takes; a field whose value does not fit is left alone, never truncated), then the events.
   */
  function writeForm(): FillResult {
    const parts = [...new Set(formTargets.map((x) => x.part))];
    const found = { ok: true as const, username: false, password: false, code: false, parts,
      targets: formTargets.map((x) => `${x.part}@${x.index}`) };
    if (!write) {
      return found;
    }
    const pad = (n: string): string => (n.length === 1 ? `0${n}` : n);
    const textOf = (el: HTMLElement): string => String(getAttribute.call(el, 'placeholder') ?? '').toUpperCase();
    /** The option of a select whose value or text matches; numbers compare as numbers (01 and 1). */
    const option = (el: HTMLSelectElement, wanted: readonly string[], number: number | null): string | null => {
      const norm = (v: unknown): string => (typeof v === 'string' ? v : '').trim().toLowerCase();
      for (const o of Array.from(elementQsa.call(el, 'option') as NodeListOf<HTMLOptionElement>)) {
        if (optionDisabledOf.call(o) === true) {
          continue;
        }
        const value = norm(optionValueOf.call(o));
        const label = norm(optionTextOf.call(o));
        if (value === '' && label === '') {
          continue;
        }
        if (wanted.some((w) => w.toLowerCase() === value || w.toLowerCase() === label)
          || number !== null && [value, label].some((v) => /^[0-9]{1,4}$/.test(v) && Number.parseInt(v, 10) === number)) {
          return String(optionValueOf.call(o));
        }
      }
      return null;
    };
    const valueFor = (el: HTMLElement, part: string, value: string): string | null => {
      if (el instanceof HTMLSelectElement) {
        switch (part) {
          case 'cc-exp': {
            const [y = '', m = ''] = value.split('-');
            return option(el, [`${m}/${y.slice(2)}`, `${m}/${y}`, `${m}-${y.slice(2)}`, `${m}-${y}`, value], null);
          }
          case 'cc-exp-month':
          case 'bday-month':
          case 'bday-day':
            return option(el, [value], Number.parseInt(value, 10));
          case 'cc-exp-year':
          case 'bday-year':
            return option(el, [value, value.slice(2)], null);
          default:
            return option(el, [value], null);
        }
      }
      if (el instanceof HTMLTextAreaElement) {
        return value;
      }
      const input = el as HTMLInputElement;
      let out = value;
      if (part === 'cc-exp') {
        const [y = '', m = ''] = value.split('-');
        if (type(input) === 'month') {
          out = value;
        } else {
          const hint = textOf(input);
          const sep = /MM\s*([/\-. ])?\s*Y/.exec(hint)?.[1] ?? (Number(maxLengthOf.call(input)) === 4 ? '' : '/');
          const long = /YYYY/.test(hint) || Number(maxLengthOf.call(input)) === 7;
          out = `${m}${sep}${long ? y : y.slice(2)}`;
        }
      } else if (part === 'cc-exp-year' || part === 'bday-year') {
        out = Number(maxLengthOf.call(input)) === 2 || /^\s*YY\s*$/.test(textOf(input)) ? value.slice(2) : value;
      } else if (part === 'cc-exp-month' || part === 'bday-month' || part === 'bday-day') {
        out = pad(value);
      } else if (part === 'street-address') {
        out = value.split('\n').join(', ');
      }
      const max = Number(maxLengthOf.call(input));
      return max > 0 && out.length > max ? null : out;
    };
    const written: HTMLElement[] = [];
    for (const { el, part } of formTargets) {
      const value = Object.hasOwn(values, part) ? values[part] : undefined;
      if (typeof value !== 'string' || value === '') {
        continue; // the entry has no such value: the field is left as it is
      }
      const out = valueFor(el, part, value);
      if (out === null) {
        continue;
      }
      if (el instanceof HTMLSelectElement) {
        setSelectValue?.call(el, out);
      } else if (el instanceof HTMLTextAreaElement) {
        setAreaValue?.call(el, out);
      } else {
        setValue?.call(el, out);
      }
      written.push(el);
    }
    for (const el of written) {
      dispatch.call(el, new Event('input', { bubbles: true, composed: true }));
      dispatch.call(el, new Event('change', { bubbles: true }));
    }
    return found;
  }

  // -------- IntersectionObserver v2, where the browser has it: every target reported visible
  if (hasV2 && Observer !== undefined) {
    const visible = await new Promise<boolean>((resolve) => {
      const seen = new Map<Element, boolean>();
      const observer = new Observer((entries) => {
        for (const entry of entries) {
          seen.set(entry.target, (entry as IntersectionObserverEntry & { isVisible?: boolean }).isVisible === true);
        }
        if (seen.size === targets.length) {
          observer.disconnect();
          resolve([...seen.values()].every(Boolean));
        }
      }, { trackVisibility: true, delay: 100 } as IntersectionObserverInit);
      for (const el of targets) {
        observer.observe(el);
      }
      setTimeout(() => {
        observer.disconnect();
        resolve(false);
      }, 1000);
    });
    if (!visible) {
      return { ok: false, reason: 'FORM_HIDDEN' };
    }
  }

  // -------- every check of every target, again, in the same task as the writes: all before any write
  if (self.origin !== expectedOrigin) {
    return { ok: false, reason: 'PAGE_CHANGED' };
  }
  if (frame !== false && frameRefused()) {
    return { ok: false, reason: 'FRAME_REFUSED' };
  }
  for (const el of targets) {
    if (!usable(el)) {
      return { ok: false, reason: 'FORM_HIDDEN' };
    }
  }
  if (mode === 'card' || mode === 'identity') {
    return writeForm();
  }
  const found = { ok: true as const, username: userField !== null, password: passField !== null || newFields.length > 0,
    code: codeField !== null };
  if (mode === 'save') {
    return { ...found, values: { username: userField === null ? '' : valueOf(userField), password: savedPassword } };
  }
  if (mode === 'new' && !write) {
    return { ...found, suggestion: userField === null ? '' : valueOf(userField) };
  }
  if (!write) {
    return found;
  }

  // -------- the writes, then the events (a synchronous handler cannot move a field between checks and writes)
  const written: HTMLInputElement[] = [];
  // an empty value was not asked for (the check found no such field then): never clear a field
  if (codeField !== null && first !== '') {
    setValue.call(codeField, first);
    written.push(codeField);
  }
  if (userField !== null && first !== '') {
    setValue.call(userField, first);
    written.push(userField);
  }
  if (mode === 'new') {
    // the new password into the new-password field and its confirmation, the same value
    for (const el of second === '' ? [] : newFields) {
      setValue.call(el, second);
      written.push(el);
    }
  } else if (passField !== null && second !== '') {
    setValue.call(passField, second);
    written.push(passField);
  }
  for (const el of written) {
    dispatch.call(el, new Event('input', { bubbles: true, composed: true }));
    dispatch.call(el, new Event('change', { bubbles: true }));
  }
  return found;
}
