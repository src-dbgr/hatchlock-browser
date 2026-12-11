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

export type FillMode = 'login' | 'code';

export type FillResult =
  | { readonly ok: true; readonly username: boolean; readonly password: boolean; readonly code: boolean }
  | { readonly ok: false; readonly reason: 'PAGE_CHANGED' | 'NOT_TOP' | 'NO_FORM' | 'NO_CODE_FIELD' | 'FORM_HIDDEN' };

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
  const dispatch = EventTarget.prototype.dispatchEvent;
  const elementsFromPoint = (D as Partial<Document>).elementsFromPoint;
  const activeElementOf = getter(D, 'activeElement');
  const isConnectedOf = getter(N, 'isConnected');
  const parentElementOf = getter(N, 'parentElement');
  const typeOf = getter(I, 'type');
  const formOf = getter(I, 'form');
  const disabledOf = getter(I, 'disabled');
  const readOnlyOf = getter(I, 'readOnly');
  const setValue = proto(I, 'value').set;
  const computed = globalThis.getComputedStyle;
  const doc = document;

  // -------- the document must still be the one the probe saw, and the top one
  if (self.origin === 'null' || self.origin !== expectedOrigin) {
    return { ok: false, reason: 'PAGE_CHANGED' };
  }
  if (globalThis.top !== globalThis.self) {
    return { ok: false, reason: 'NOT_TOP' };
  }
  if (setValue === undefined || typeof elementsFromPoint !== 'function') {
    return { ok: false, reason: 'FORM_HIDDEN' }; // fail closed where a check cannot run
  }

  const inputs: HTMLInputElement[] = Array.from(qsa.call(doc, 'input') as NodeListOf<HTMLInputElement>);
  const type = (el: HTMLInputElement): string => String(typeOf.call(el)).toLowerCase();
  const tokens = (el: HTMLInputElement): string[] =>
    String(getAttribute.call(el, 'autocomplete') ?? '').toLowerCase().split(/\s+/);
  const isCodeField = (el: HTMLInputElement): boolean => tokens(el).includes('one-time-code')
    && ['text', 'tel', 'number', 'password'].includes(type(el));
  const isPassword = (el: HTMLInputElement): boolean => type(el) === 'password' && !isCodeField(el);
  const isUsername = (el: HTMLInputElement): boolean => ['text', 'email', 'tel'].includes(type(el))
    && !isCodeField(el);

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
    const own = computed(el);
    if (own.visibility !== 'visible') {
      return false;
    }
    for (let node: Element | null = el; node !== null; node = parentElementOf.call(node) as Element | null) {
      const style = computed(node);
      if (style.display === 'none' || Number.parseFloat(style.opacity) !== 1) {
        return false;
      }
    }
    const top = elementsFromPoint.call(doc, r.left + r.width / 2, r.top + r.height / 2)[0];
    return top === el;
  };

  // -------- the targets
  const focused = activeElementOf.call(doc);
  const focusedInput = focused instanceof HTMLInputElement ? focused : null;
  let targets: HTMLInputElement[];
  let userField: HTMLInputElement | null = null;
  let passField: HTMLInputElement | null = null;
  let codeField: HTMLInputElement | null = null;

  if (mode === 'code') {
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
    // the focused field's form, else the single form (or the set of fields outside any form) with exactly one
    // visible password field; anything else asks the user to click into the username field first
    let scope: HTMLFormElement | null;
    if (focusedInput !== null && (isPassword(focusedInput) || isUsername(focusedInput))) {
      scope = formOf.call(focusedInput) as HTMLFormElement | null;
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
    if (focusedInput !== null && isPassword(focusedInput)) {
      passField = focusedInput;
    } else {
      const passwords = inScope.filter((el) => isPassword(el) && usable(el));
      if (passwords.length > 1) {
        return { ok: false, reason: 'NO_FORM' }; // a sign-up or change form: which one is meant is not clear
      }
      passField = passwords[0] ?? null;
    }
    if (focusedInput !== null && isUsername(focusedInput)) {
      userField = focusedInput;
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
  const Observer = globalThis.IntersectionObserver as typeof IntersectionObserver | undefined;
  const entryProto = (globalThis as { IntersectionObserverEntry?: { prototype: object } }).IntersectionObserverEntry;
  if (Observer !== undefined && entryProto !== undefined && 'isVisible' in entryProto.prototype) {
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
  const found = { ok: true as const, username: userField !== null, password: passField !== null,
    code: codeField !== null };
  if (!write) {
    return found;
  }

  // -------- the writes, then the events (a synchronous handler cannot move a field between checks and writes)
  const written: HTMLInputElement[] = [];
  if (codeField !== null) {
    setValue.call(codeField, first);
    written.push(codeField);
  }
  if (userField !== null && first !== '') {
    setValue.call(userField, first);
    written.push(userField);
  }
  if (passField !== null) {
    setValue.call(passField, second);
    written.push(passField);
  }
  for (const el of written) {
    dispatch.call(el, new Event('input', { bubbles: true, composed: true }));
    dispatch.call(el, new Event('change', { bubbles: true }));
  }
  return found;
}
