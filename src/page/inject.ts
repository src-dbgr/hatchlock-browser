/**
 * The two functions the background injects with `scripting.executeScript` into the top document of the active tab
 * (concept 7.1 to 7.3). They run in the extension's isolated world, so the page cannot change the prototypes they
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

/**
 * `login`: username and password of a login form; `code`: a one-time-code field; `save`: read the username and the
 * password the user typed into the visible form (concept 9, only with `write` false); `new`: the new-password field
 * of a sign-up or change-password form, and its confirmation (generate and fill).
 */
export type FillMode = 'login' | 'code' | 'save' | 'new';

export type FillResult =
  | {
    readonly ok: true; readonly username: boolean; readonly password: boolean; readonly code: boolean;
    /** `save`: what the form holds at the click (plain strings: the page's own values). */
    readonly values?: { readonly username: string; readonly password: string };
    /** `new`: the value of the form's visible username or email field, as a suggestion for the popup. */
    readonly suggestion?: string;
  }
  | {
    readonly ok: false; readonly reason: 'PAGE_CHANGED' | 'NOT_TOP' | 'NO_FORM' | 'NO_CODE_FIELD' | 'FORM_HIDDEN'
      | 'NO_NEW_PASSWORD_FIELD' | 'PASSWORD_MISMATCH' | 'EMPTY_PASSWORD';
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
 */
export async function fillPage(expectedOrigin: string, mode: FillMode, write: boolean, first: string,
  second: string): Promise<FillResult> {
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

  // -------- the document must still be the one the probe saw, and the top one
  if (self.origin === 'null' || self.origin !== expectedOrigin) {
    return { ok: false, reason: 'PAGE_CHANGED' };
  }
  if (globalThis.top !== globalThis.self) {
    return { ok: false, reason: 'NOT_TOP' };
  }
  if (setValue === undefined || getValue === undefined || typeof elementsFromPoint !== 'function') {
    return { ok: false, reason: 'FORM_HIDDEN' }; // fail closed where a check cannot run
  }

  // IntersectionObserver v2 (Chromium) computes occlusion by any content, including overlays that take no pointer
  // events; without it (Firefox) the stricter heuristics below run as well
  const Observer = globalThis.IntersectionObserver as typeof IntersectionObserver | undefined;
  const entryProto = (globalThis as { IntersectionObserverEntry?: { prototype: object } }).IntersectionObserverEntry;
  const hasV2 = Observer !== undefined && entryProto !== undefined && 'isVisible' in entryProto.prototype;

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
  const overlaid = (el: HTMLInputElement, r: DOMRect, ancestors: ReadonlySet<Element>): boolean => {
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

  /** 7.3: enabled, writable, connected, in the viewport, 8x8 at least, visible, opaque up to the root, on top. */
  const usable = (el: HTMLInputElement): boolean => {
    if (disabledOf.call(el) === true || readOnlyOf.call(el) === true || isConnectedOf.call(el) !== true) {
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
  let targets: HTMLInputElement[];
  let userField: HTMLInputElement | null = null;
  let passField: HTMLInputElement | null = null;
  let codeField: HTMLInputElement | null = null;
  /** `new`: the new password and its confirmation (one or two fields), all written with the same value. */
  let newFields: HTMLInputElement[] = [];
  let savedPassword = '';
  const valueOf = (el: HTMLInputElement): string => String(getValue.call(el));

  if (mode === 'save' || mode === 'new') {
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
  for (const el of targets) {
    if (!usable(el)) {
      return { ok: false, reason: 'FORM_HIDDEN' };
    }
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
