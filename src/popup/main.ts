import type { Request, Response } from '../shared/messages';
import { extensionApi } from '../shared/env';
import { t, uiLanguage } from '../shared/i18n';
import { applyTheme, loadSettings } from '../shared/settings';
import { ACTION_DELAY_MS, Popup } from './app';
import { targetTab } from './target';

async function main(): Promise<void> {
  const api = extensionApi();
  const root = document.getElementById('app');
  if (root === null) {
    return;
  }
  document.documentElement.lang = uiLanguage();
  document.title = t('extName');
  applyTheme(document, (await loadSettings(api.storage.local)).theme);
  const tabId = await targetTab(location.search, async () => {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return tab?.id;
  });
  const popup = new Popup({
    root,
    tabId,
    send: (request: Request) => api.runtime.sendMessage<Request, Response>(request),
    close: () => window.close(),
    guard: {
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
    },
    openSettings: () => {
      void api.runtime.openOptionsPage().finally(() => window.close());
    },
  });
  await popup.start();
}

void main();
