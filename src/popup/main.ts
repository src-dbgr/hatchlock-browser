import type { Request, Response } from '../shared/messages';
import { extensionApi } from '../shared/env';
import { Popup } from './app';

async function main(): Promise<void> {
  const api = extensionApi();
  const root = document.getElementById('app');
  if (root === null) {
    return;
  }
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  const popup = new Popup({
    root,
    tabId: tab?.id ?? -1,
    send: (request: Request) => api.runtime.sendMessage<Request, Response>(request),
    close: () => window.close(),
  });
  await popup.start();
}

void main();
