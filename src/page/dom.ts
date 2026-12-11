/**
 * DOM access for the inline menu that a page cannot redirect (DOM clobbering): `<img name="querySelectorAll">` or
 * `<form name="documentElement">` replace the document's own properties, and a form's named controls replace the
 * form's, also as seen from an extension's isolated world. So every method and accessor is taken from the
 * prototypes and called with `.call`. They are looked up when used: the prototypes of the isolated world cannot be
 * changed by the page.
 */

function descriptor(target: object, name: string): PropertyDescriptor {
  let o: object | null = target;
  while (o !== null) {
    const d = Object.getOwnPropertyDescriptor(o, name);
    if (d !== undefined) {
      return d;
    }
    o = Object.getPrototypeOf(o) as object | null;
  }
  throw new Error('missing ' + name);
}

function get<T>(proto: object, name: string, self: unknown): T {
  const g = descriptor(proto, name).get;
  if (g === undefined) {
    throw new Error('no getter ' + name);
  }
  return g.call(self) as T;
}

function method<T>(proto: object, name: string, self: unknown, ...args: unknown[]): T {
  const f = descriptor(proto, name).value as unknown;
  if (typeof f !== 'function') {
    throw new Error('no method ' + name);
  }
  return (f as (...a: unknown[]) => T).call(self, ...args);
}

/**
 * `addEventListener`/`removeEventListener` from `EventTarget.prototype`. Only where that refuses the target (a test
 * environment whose global object is not a real window; never a browser's window or document) the target's own.
 */
function events(target: EventTarget, name: 'addEventListener' | 'removeEventListener', ...args: unknown[]): void {
  try {
    method<void>(EventTarget.prototype, name, target, ...args);
  } catch (e) {
    if ((e as { name?: unknown } | null)?.name !== 'TypeError' || target instanceof Node) {
      throw e;
    }
    (target[name] as (...a: unknown[]) => void).call(target, ...args);
  }
}

const D = (): object => Document.prototype;
const E = (): object => Element.prototype;
const N = (): object => Node.prototype;

export const dom = {
  documentElement: (doc: Document): HTMLElement => get<HTMLElement>(D(), 'documentElement', doc),
  body: (doc: Document): HTMLElement | null => get<HTMLElement | null>(D(), 'body', doc),
  activeElement: (doc: Document): Element | null => get<Element | null>(D(), 'activeElement', doc),
  visibilityState: (doc: Document): string => get<string>(D(), 'visibilityState', doc),
  createElement: (doc: Document, tag: string): HTMLElement => method<HTMLElement>(D(), 'createElement', doc, tag),
  createElementNS: (doc: Document, ns: string, tag: string): Element =>
    method<Element>(D(), 'createElementNS', doc, ns, tag),
  /** `querySelectorAll` of a document, an element or a shadow root (a DocumentFragment). */
  querySelectorAll: (scope: Document | Element | DocumentFragment, selector: string): Element[] => {
    const proto = scope instanceof Document ? D() : scope instanceof Element ? E() : DocumentFragment.prototype;
    return Array.from(method<NodeListOf<Element>>(proto, 'querySelectorAll', scope, selector));
  },
  elementsFromPoint: (doc: Document, x: number, y: number): Element[] | null => {
    const f = (Document.prototype as Partial<Document>).elementsFromPoint;
    return typeof f === 'function' ? Array.from(f.call(doc, x, y)) : null;
  },
  rect: (el: Element): DOMRect => method<DOMRect>(E(), 'getBoundingClientRect', el),
  parentElement: (node: Node): Element | null => get<Element | null>(N(), 'parentElement', node),
  parentNode: (node: Node): Node | null => get<Node | null>(N(), 'parentNode', node),
  isConnected: (node: Node): boolean => get<boolean>(N(), 'isConnected', node),
  rootNode: (node: Node): Node => method<Node>(N(), 'getRootNode', node),
  contains: (node: Node, other: Node): boolean => method<boolean>(N(), 'contains', node, other),
  hostOf: (root: ShadowRoot): Element => get<Element>(ShadowRoot.prototype, 'host', root),
  matches: (el: Element, selector: string): boolean => method<boolean>(E(), 'matches', el, selector),
  getAttribute: (el: Element, name: string): string | null => method<string | null>(E(), 'getAttribute', el, name),
  attributeCount: (el: Element): number => get<NamedNodeMap>(E(), 'attributes', el).length,
  listen: (target: EventTarget, type: string, fn: (event: never) => void, options?: AddEventListenerOptions | boolean):
    void => {
    events(target, 'addEventListener', type, fn, options);
  },
  unlisten: (target: EventTarget, type: string, fn: (event: never) => void, options?: EventListenerOptions | boolean):
    void => {
    events(target, 'removeEventListener', type, fn, options);
  },
};

/** Whether this engine knows a selector (tested on a fragment of our own, which the page cannot clobber). */
export function knowsSelector(doc: Document, selector: string): boolean {
  try {
    const fragment = method<DocumentFragment>(D(), 'createDocumentFragment', doc);
    dom.querySelectorAll(fragment, selector);
    return true;
  } catch {
    return false;
  }
}

/**
 * The shadow root of an element, open or closed, where the browser lets an extension see closed ones (Chrome
 * `chrome.dom.openOrClosedShadowRoot`, Firefox `element.openOrClosedShadowRoot` in content scripts); else the
 * open one.
 */
export function shadowRootOf(el: Element): ShadowRoot | null {
  try {
    const chromeDom = (globalThis as unknown as {
      chrome?: { dom?: { openOrClosedShadowRoot?: (e: HTMLElement) => ShadowRoot | null } };
    }).chrome?.dom;
    if (typeof chromeDom?.openOrClosedShadowRoot === 'function') {
      return el instanceof HTMLElement ? chromeDom.openOrClosedShadowRoot(el) : null;
    }
    const firefox = (el as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot;
    if (firefox !== undefined) {
      return firefox;
    }
    return get<ShadowRoot | null>(E(), 'shadowRoot', el);
  } catch {
    return null;
  }
}
