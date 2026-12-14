/**
 * The parts of the background that touch the browser's APIs and decide something, kept apart from `main.ts` so
 * that they can be tested with a mocked runtime: who may send requests, and where the scripts are injected.
 */

import { fillPage, probeFrame, probeOrigin, topHasSandboxedFrames, type FillResult, type FrameProbe }
  from '../page/inject';
import { parseInlineRequest, parseRequest, type InlineOpenAnswer, type InlineOpenRequest, type Request,
  type Response } from '../shared/messages';
import type { InjectTarget, Injector, ProbedFrame } from './controller';

/** The part of a message's sender that the gate looks at. */
export interface Sender {
  readonly id?: string | undefined;
  readonly url?: string | undefined;
  /** The sending document's origin (Chrome; Firefox does not report it). */
  readonly origin?: string | undefined;
  readonly frameId?: number | undefined;
  readonly tab?: { readonly id?: number | undefined; readonly windowId?: number | undefined } | undefined;
}

/**
 * Only the extension's own toolbar popup: never a tab (a content script or an extension window, which has its own
 * gate, `InlineRoutes.admit`), another extension or a web page.
 */
export function isFromPopup(sender: Sender, runtimeId: string, popupUrl: string): boolean {
  return sender.id === runtimeId && sender.tab === undefined && sender.url === popupUrl;
}

/**
 * The requests the options page may send: only *Disconnect this browser*. It gets no view, no candidates and no
 * fill. The options page opens in a tab, so its sender carries that tab; it is still the extension's own page,
 * recognised by the extension id and its exact URL.
 */
export const OPTIONS_REQUESTS: ReadonlySet<Request['type']> = new Set(['disconnect']);

/** The extension's own options page (exact URL, no query or fragment), from no other extension. */
export function isFromOptions(sender: Sender, runtimeId: string, optionsUrl: string): boolean {
  return sender.id === runtimeId && sender.url === optionsUrl;
}

/** The inline menu's routes (background/inline.ts): its content script's request and its extension window. */
export interface InlineRoutes {
  /** Synchronous pre-check: the sender may be the inline menu's content script. */
  isFromPage(sender: Sender): boolean;
  open(sender: Sender, request: InlineOpenRequest): Promise<InlineOpenAnswer>;
  /** Synchronous pre-check: the sender may be the extension window opened for the inline menu. */
  mayBeWindow(sender: Sender): boolean;
  /**
   * The extension window's gate; the window then sends the popup's requests. Resolves to the window's own key, or
   * null to refuse.
   */
  admit(sender: Sender, request: Request): Promise<string | null>;
}

export interface MessageRuntime {
  readonly id: string;
  getURL(path: string): string;
  readonly onMessage: {
    addListener(listener: (message: unknown, sender: Sender,
      sendResponse: (response: Response | InlineOpenAnswer) => void) => boolean): void;
  };
}

/**
 * Answers the popup's requests, one at a time (views and clicks never interleave), and the options page's
 * *Disconnect*. With `inline`, also the inline menu's `inline-open` (from its content script) and the popup's
 * requests from the extension window it opened, once `admit` let them through. Anything else, or anything not of a
 * request's shape, gets no answer at all; a window request that `admit` refuses gets an empty answer (the decision
 * is asynchronous).
 */
/** Which UI sent a request: each has its own view and candidates, so a click acts on the tab that UI showed. */
export const TOOLBAR_POPUP = 'popup';
export const OPTIONS_PAGE = 'options';

export function listen(runtime: MessageRuntime, handle: (request: Request, ui: string) => Promise<Response>,
  afterEach: () => void = () => undefined, inline?: InlineRoutes): void {
  const popupUrl = runtime.getURL('popup.html');
  const optionsUrl = runtime.getURL('options.html');
  let chain: Promise<unknown> = Promise.resolve();
  const run = (work: () => Promise<Response>, sendResponse: (response: Response) => void): void => {
    const next = chain.then(work);
    chain = next.catch(() => undefined);
    next.then(sendResponse, () => {
      sendResponse({ outcome: { kind: 'failed', code: 'PROTOCOL' } });
    }).finally(afterEach);
  };
  runtime.onMessage.addListener((message, sender, sendResponse) => {
    const fromPopup = isFromPopup(sender, runtime.id, popupUrl);
    if (fromPopup || isFromOptions(sender, runtime.id, optionsUrl)) {
      const request = parseRequest(message);
      if (request === null || (!fromPopup && !OPTIONS_REQUESTS.has(request.type))) {
        return false;
      }
      run(() => handle(request, fromPopup ? TOOLBAR_POPUP : OPTIONS_PAGE), sendResponse);
      return true;
    }
    if (inline === undefined) {
      return false;
    }
    if (inline.mayBeWindow(sender)) {
      const request = parseRequest(message);
      if (request === null) {
        return false;
      }
      run(async () => {
        const ui = await inline.admit(sender, request);
        return ui === null ? {} : handle(request, ui);
      }, sendResponse);
      return true;
    }
    if (inline.isFromPage(sender)) {
      const request = parseInlineRequest(message);
      if (request === null) {
        return false;
      }
      inline.open(sender, request).then(sendResponse, () => {
        sendResponse({ opened: null });
      });
      return true;
    }
    return false;
  });
}

/**
 * One handler (a Controller) per UI, made on first use: the toolbar popup, the options page, and each extension
 * window of the inline menu. Each keeps the view and the candidates it showed, so a Fill always acts on the tab
 * that UI viewed, never on one another UI viewed in between.
 */
export function perUi<T>(make: () => T): { get(ui: string): T; prune(open: ReadonlySet<string>): void } {
  const all = new Map<string, T>();
  return {
    get(ui) {
      let c = all.get(ui);
      if (c === undefined) {
        c = make();
        all.set(ui, c);
      }
      return c;
    },
    /** Drops the state of extension windows that are no longer open. */
    prune(open) {
      for (const key of [...all.keys()]) {
        if (key.startsWith('window:') && !open.has(key)) {
          all.delete(key);
        }
      }
    },
  };
}

/** The part of `scripting` the injector uses. */
export interface Scripting {
  executeScript(injection: {
    target: { tabId: number; frameIds?: number[]; documentIds?: string[]; allFrames?: boolean };
    world: 'ISOLATED';
    func: (...args: never[]) => unknown;
    args?: unknown[];
  }): Promise<{ frameId: number; documentId?: string; result?: unknown }[]>;
}

function isFillResult(value: unknown): value is FillResult {
  return typeof value === 'object' && value !== null && typeof (value as { ok?: unknown }).ok === 'boolean';
}

/** A frame probe's answer of exactly its shape; anything else describes no frame. */
function isFrameProbe(value: unknown): value is FrameProbe {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return typeof v.origin === 'string' && typeof v.top === 'boolean' && typeof v.own === 'boolean'
    && typeof v.focused === 'boolean' && typeof v.login === 'boolean' && typeof v.child === 'boolean'
    && typeof v.v2 === 'boolean';
}

/**
 * Probe and fill. Chrome addresses the fill to exactly the probed document (`documentIds`); a Chrome probe without
 * a documentId is treated as a page that cannot be filled, never as frame 0. Firefox has no documentId and uses
 * the probed frame id, with the fill's own `self.origin` check (concept 7.2). The fill tells the script whether it
 * must run in the top document, a frame of the top page's origin or one of another origin (concept 6.6), from the
 * frame id the browser gave and the origins the background compared, never from a page.
 */
export function injector(scripting: Scripting, target: 'chrome' | 'firefox'): Injector {
  const targetOf = (t: InjectTarget): { tabId: number; frameIds?: number[]; documentIds?: string[] } => {
    if (t.documentId !== undefined) {
      return { tabId: t.tabId, documentIds: [t.documentId] };
    }
    if (target === 'chrome') {
      throw new Error('no document id');
    }
    return { tabId: t.tabId, frameIds: [t.frameId] };
  };
  return {
    async probe(tabId) {
      const [result] = await scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'ISOLATED',
        func: probeOrigin });
      if (result === undefined || typeof result.result !== 'string' || result.frameId !== 0) {
        return null;
      }
      const documentId = typeof result.documentId === 'string' && result.documentId !== '' ? result.documentId
        : undefined;
      if (target === 'chrome' && documentId === undefined) {
        return null;
      }
      return { origin: result.result, target: { tabId, frameId: 0, documentId } };
    },
    async frames(tabId) {
      // only the frames the extension may reach (the browser leaves out the others); Chrome: each with its document
      const results = await scripting.executeScript({ target: { tabId, allFrames: true }, world: 'ISOLATED',
        func: probeFrame });
      const frames: ProbedFrame[] = [];
      for (const result of results) {
        const documentId = typeof result.documentId === 'string' && result.documentId !== '' ? result.documentId
          : undefined;
        if (!isFrameProbe(result.result) || !Number.isSafeInteger(result.frameId) || result.frameId < 0
          || (target === 'chrome' && documentId === undefined)) {
          continue;
        }
        frames.push({ ...result.result, target: { tabId, frameId: result.frameId, documentId } });
      }
      return frames;
    },
    async topSandboxed(t) {
      const [result] = await scripting.executeScript({ target: targetOf(t), world: 'ISOLATED',
        func: topHasSandboxedFrames });
      // only a clear "no" from the top document itself; anything else counts as sandboxed
      return !(result !== undefined && result.frameId === 0 && result.result === false);
    },
    async fill(t, expectedOrigin, mode, write, first, second, values = {}, expected = []) {
      const [result] = await scripting.executeScript({ target: targetOf(t), world: 'ISOLATED',
        func: fillPage, args: [expectedOrigin, mode, write, first, second, values, expected,
          t.frameId === 0 ? false : t.crossOrigin === true ? 'cross' : 'same'] });
      const value: unknown = result?.result;
      return isFillResult(value) ? value : null;
    },
  };
}
