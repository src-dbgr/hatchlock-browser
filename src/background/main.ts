/**
 * The background (service worker in Chrome, event page in Firefox): wires the browser's APIs to the bridge and the
 * controller. It answers only the extension's own popup and the options page's *Disconnect*: no
 * `externally_connectable`, no message from a web page or a content script (there is none), no `postMessage`
 * listener (concept 7.1). It logs nothing.
 */

import { Bridge } from '../bridge/bridge';
import { browserPairingStore } from '../bridge/pairing-store';
import type { NativePort } from '../bridge/relay';
import { NATIVE_HOST, TARGET, extensionApi } from '../shared/env';
import { browserName, callerOf } from '../shared/origin';
import { loadSettings } from '../shared/settings';
import { Controller } from './controller';
import { injector, listen, type Scripting } from './wiring';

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

const brands = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands
  ?.map((b) => b.brand) ?? [];
const brave = 'brave' in navigator;

const bridge = new Bridge({
  connect: connectNative,
  caller: callerOf(api.runtime.id, TARGET),
  store: browserPairingStore(indexedDB, api.storage.local),
});
const controller = new Controller(bridge, { get: (tabId) => api.tabs.get(tabId) },
  injector(api.scripting as unknown as Scripting, TARGET),
  browserName(TARGET, brands, brave), () => loadSettings(api.storage.local));

let idle: ReturnType<typeof setTimeout> | undefined;

listen(api.runtime, (request) => {
  clearTimeout(idle);
  return controller.handle(request);
}, () => {
  idle = setTimeout(() => {
    bridge.closeAll();
  }, IDLE_MS);
});
