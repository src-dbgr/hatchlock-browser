/**
 * The background (service worker in Chrome, event page in Firefox): wires the browser's APIs to the bridge and the
 * controller. It answers only the extension's own popup: no `externally_connectable`, no message from a tab (there
 * is no content script), no `postMessage` listener (concept 7.1). It logs nothing.
 */

import { Bridge } from '../bridge/bridge';
import { browserPairingStore } from '../bridge/pairing-store';
import type { NativePort } from '../bridge/relay';
import { fillPage, probeOrigin, type FillResult } from '../page/inject';
import { NATIVE_HOST, TARGET, extensionApi } from '../shared/env';
import { parseRequest, type Response } from '../shared/messages';
import { browserName, callerOf } from '../shared/origin';
import { Controller, type InjectTarget, type Injector } from './controller';

const api = extensionApi();

/** Ports to the relay close after this long without a popup request, so idle relays do not keep running. */
const IDLE_MS = 10 * 60 * 1000;

function connectNative(): NativePort {
  const port = api.runtime.connectNative(NATIVE_HOST);
  return {
    send: (message) => port.postMessage(message),
    close: () => port.disconnect(),
    onMessage: (listener) => port.onMessage.addListener((message: unknown) => listener(message)),
    onDisconnect: (listener) => port.onDisconnect.addListener((p: chrome.runtime.Port & { error?: { message?: string } }) => {
      listener(api.runtime.lastError?.message ?? p.error?.message ?? null);
    }),
  };
}

function isFillResult(value: unknown): value is FillResult {
  return typeof value === 'object' && value !== null && typeof (value as { ok?: unknown }).ok === 'boolean';
}

function targetOf(target: InjectTarget): chrome.scripting.InjectionTarget {
  // Chrome: exactly the probed document; Firefox (no documentId): the tab's top frame
  return target.documentId !== undefined
    ? { tabId: target.tabId, documentIds: [target.documentId] }
    : { tabId: target.tabId, frameIds: [target.frameId] };
}

const injector: Injector = {
  async probe(tabId) {
    const [result] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'ISOLATED',
      func: probeOrigin });
    if (result === undefined || typeof result.result !== 'string' || result.frameId !== 0) {
      return null;
    }
    const documentId = (result as { documentId?: unknown }).documentId;
    return { origin: result.result, target: { tabId, frameId: 0,
      documentId: typeof documentId === 'string' ? documentId : undefined } };
  },
  async fill(target, expectedOrigin, mode, write, first, second) {
    const [result] = await api.scripting.executeScript({ target: targetOf(target), world: 'ISOLATED', func: fillPage,
      args: [expectedOrigin, mode, write, first, second] });
    const value: unknown = result?.result;
    return isFillResult(value) ? value : null;
  },
};

const brands = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands
  ?.map((b) => b.brand) ?? [];
const brave = 'brave' in navigator;

const bridge = new Bridge({
  connect: connectNative,
  caller: callerOf(api.runtime.id, TARGET),
  store: browserPairingStore(indexedDB, api.storage.local),
});
const controller = new Controller(bridge, { get: (tabId) => api.tabs.get(tabId) }, injector,
  browserName(TARGET, brands, brave));

const popupUrl = api.runtime.getURL('popup.html');
let chain: Promise<unknown> = Promise.resolve();
let idle: ReturnType<typeof setTimeout> | undefined;

api.runtime.onMessage.addListener((message: unknown, sender: chrome.runtime.MessageSender,
  sendResponse: (response: Response) => void) => {
  // only the extension's own popup; never a tab (sender.tab), another extension or a web page
  if (sender.id !== api.runtime.id || sender.tab !== undefined || sender.url !== popupUrl) {
    return false;
  }
  const request = parseRequest(message);
  if (request === null) {
    return false;
  }
  clearTimeout(idle);
  // one request at a time: the popup's clicks and views never interleave
  const next = chain.then(() => controller.handle(request));
  chain = next.catch(() => undefined);
  next.then(sendResponse, () => sendResponse({ outcome: { kind: 'failed', code: 'PROTOCOL' } }))
    .finally(() => {
      idle = setTimeout(() => bridge.closeAll(), IDLE_MS);
    });
  return true;
});
