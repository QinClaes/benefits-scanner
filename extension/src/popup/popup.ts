import { send } from '../shared/messages.ts';
import { bundledPlatforms } from '../ui/platforms.ts';
import { mountPopup } from './view.ts';

const HOST_ORIGINS = ['https://*/*', 'http://*/*'];

async function main(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const app = await mountPopup({
    doc: document,
    root,
    send,
    platforms: bundledPlatforms(),
    navigatorLanguages: navigator.languages,
    getActiveTabId: async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab?.id;
    },
    openOptions: () => {
      void chrome.runtime.openOptionsPage();
      window.close();
    },
    // Called directly from the click handler so the browser sees a user gesture.
    requestHostPermission: () => chrome.permissions.request({ origins: HOST_ORIGINS }),
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'settings.v1' in changes) void app.refresh();
  });
}

void main();
