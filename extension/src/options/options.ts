import { send } from '../shared/messages.ts';
import { bundledPlatforms } from '../ui/platforms.ts';
import { mountOptions } from './view.ts';

const HOST_ORIGINS = ['https://*/*', 'http://*/*'];

async function main(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const app = await mountOptions({
    doc: document,
    root,
    send,
    platforms: bundledPlatforms(),
    navigatorLanguages: navigator.languages,
    version: chrome.runtime.getManifest().version,
    // Called directly from the click handler so the browser sees a user gesture.
    requestHostPermission: () => chrome.permissions.request({ origins: HOST_ORIGINS }),
    removeHostPermission: () => chrome.permissions.remove({ origins: HOST_ORIGINS }),
    confirm: (message) => window.confirm(message),
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    const change = changes['settings.v1'];
    if (area === 'local' && change) app.onSettingsChanged(change.newValue);
  });
  chrome.permissions.onAdded?.addListener(() => void app.refresh());
  chrome.permissions.onRemoved?.addListener(() => void app.refresh());
}

void main();
