import type { Request, Response } from '../shared/messages';
import { extensionApi } from '../shared/env';
import { applyTheme, loadSettings } from '../shared/settings';
import { Popup } from './app';
import { targetTab } from './target';

async function main(): Promise<void> {
  const api = extensionApi();
  const root = document.getElementById('app');
  if (root === null) {
    return;
  }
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
    openSettings: () => {
      void api.runtime.openOptionsPage().finally(() => window.close());
    },
  });
  await popup.start();
}

void main();
