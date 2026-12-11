/**
 * The parts of the background that touch the browser's APIs and decide something, kept apart from `main.ts` so
 * that they can be tested with a mocked runtime: who may send requests, and where the scripts are injected.
 */

import { fillPage, probeOrigin, type FillResult } from '../page/inject';
import { parseRequest, type Request, type Response } from '../shared/messages';
import type { InjectTarget, Injector } from './controller';

/** The part of a message's sender that the gate looks at. */
export interface Sender {
  readonly id?: string | undefined;
  readonly url?: string | undefined;
  readonly tab?: unknown;
}

/** Only the extension's own popup: never a tab (a content script), another extension or a web page. */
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

export interface MessageRuntime {
  readonly id: string;
  getURL(path: string): string;
  readonly onMessage: {
    addListener(listener: (message: unknown, sender: Sender, sendResponse: (response: Response) => void) =>
      boolean): void;
  };
}

/**
 * Answers the popup's requests, one at a time (views and clicks never interleave), and the options page's
 * *Disconnect*. Anything else, or anything not of a request's shape, gets no answer at all.
 */
export function listen(runtime: MessageRuntime, handle: (request: Request) => Promise<Response>,
  afterEach: () => void = () => undefined): void {
  const popupUrl = runtime.getURL('popup.html');
  const optionsUrl = runtime.getURL('options.html');
  let chain: Promise<unknown> = Promise.resolve();
  runtime.onMessage.addListener((message, sender, sendResponse) => {
    const fromPopup = isFromPopup(sender, runtime.id, popupUrl);
    if (!fromPopup && !isFromOptions(sender, runtime.id, optionsUrl)) {
      return false;
    }
    const request = parseRequest(message);
    if (request === null || (!fromPopup && !OPTIONS_REQUESTS.has(request.type))) {
      return false;
    }
    const next = chain.then(() => handle(request));
    chain = next.catch(() => undefined);
    next.then(sendResponse, () => {
      sendResponse({ outcome: { kind: 'failed', code: 'PROTOCOL' } });
    }).finally(afterEach);
    return true;
  });
}

/** The part of `scripting` the injector uses. */
export interface Scripting {
  executeScript(injection: {
    target: { tabId: number; frameIds?: number[]; documentIds?: string[] };
    world: 'ISOLATED';
    func: (...args: never[]) => unknown;
    args?: unknown[];
  }): Promise<{ frameId: number; documentId?: string; result?: unknown }[]>;
}

function isFillResult(value: unknown): value is FillResult {
  return typeof value === 'object' && value !== null && typeof (value as { ok?: unknown }).ok === 'boolean';
}

/**
 * Probe and fill. Chrome addresses the fill to exactly the probed document (`documentIds`); a Chrome probe without
 * a documentId is treated as a page that cannot be filled, never as frame 0. Firefox has no documentId and uses
 * the tab's top frame, with the fill's own `self.origin` check (concept 7.2).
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
    async fill(t, expectedOrigin, mode, write, first, second) {
      const [result] = await scripting.executeScript({ target: targetOf(t), world: 'ISOLATED',
        func: fillPage, args: [expectedOrigin, mode, write, first, second] });
      const value: unknown = result?.result;
      return isFillResult(value) ? value : null;
    },
  };
}
