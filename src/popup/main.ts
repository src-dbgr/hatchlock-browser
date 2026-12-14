import type { Request, Response } from '../shared/messages';
import { TARGET, extensionApi } from '../shared/env';
import { t, uiLanguage } from '../shared/i18n';
import { applyTheme, loadSettings } from '../shared/settings';
import { ACTION_DELAY_MS, Popup, type ActionGuard } from './app';
import { panelOpener, panelToken, watchActiveTab } from './panel';
import { targetTab } from './target';

/**
 * One page script for the toolbar popup (`popup.html`), the inline menu's extension window (`popup.html?tab=…`) and
 * the side panel (`panel.html`, marked `data-ui="panel"`): the same UI, the same background requests.
 */
async function main(): Promise<void> {
  const api = extensionApi();
  const root = document.getElementById('app');
  if (root === null) {
    return;
  }
  document.documentElement.lang = uiLanguage();
  document.title = t('extName');
  applyTheme(document, (await loadSettings(api.storage.local)).theme);
  const guard: ActionGuard = {
    delayMs: ACTION_DELAY_MS,
    now: () => performance.now(),
    focused: () => document.hasFocus(),
    later: (fn, ms) => {
      setTimeout(fn, ms);
    },
    watchFocus: (fn) => {
      window.addEventListener('focus', () => fn(true));
      window.addEventListener('blur', () => fn(false));
    },
    watchInput: (fn) => {
      document.addEventListener('pointerdown', fn, true);
      document.addEventListener('keydown', fn, true);
    },
  };

  if (document.documentElement.dataset.ui === 'panel') {
    // the side panel: the active tab of its own window, followed across tab switches and navigations
    const windowId = (await api.windows.getCurrent()).id ?? api.windows.WINDOW_ID_NONE;
    const first = (await api.tabs.query({ active: true, windowId }))[0]?.id;
    const token = panelToken(crypto);
    const popup = new Popup({
      root,
      tabId: first ?? -1,
      send: (request: Request) => api.runtime.sendMessage<{ panel: string; window: number; request: Request },
        Response>({ panel: token, window: windowId, request }),
      close: () => undefined,
      guard,
      openSettings: () => {
        void api.runtime.openOptionsPage();
      },
      panel: true,
    });
    watchActiveTab(api.tabs, windowId, first ?? null, (tabId) => {
      void popup.show(tabId);
    });
    window.addEventListener('focus', () => {
      void popup.refocused();
    });
    await popup.start();
    return;
  }

  const search = location.search;
  let activeWindow: number | undefined;
  const tabId = await targetTab(search, async () => {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    activeWindow = tab?.windowId;
    return tab?.id;
  });
  const send = (request: Request): Promise<Response> => api.runtime.sendMessage<Request, Response>(request);
  const popup = new Popup({
    root,
    tabId,
    send,
    close: () => window.close(),
    guard,
    openSettings: () => {
      void api.runtime.openOptionsPage().finally(() => window.close());
    },
    // only the toolbar popup offers the side panel, not the inline menu's window
    openPanel: new URLSearchParams(search).has('tab') ? undefined
      : panelOpener(TARGET, api, activeWindow, () => {
        void send({ type: 'panel-handoff' }).catch(() => undefined);
      }, () => window.close()),
  });
  await popup.start();
}

void main();
