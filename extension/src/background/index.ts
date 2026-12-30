/**
 * Background entry: Chrome MV3 service worker and Firefox MV3 event page (`background.scripts`).
 * All listeners are registered synchronously at top level so the browser can wake us for them.
 */
import { onAlarm, onInstalled, pruneTabStates, syncIfStale } from './alarms.ts';
import { BUILD_VERSION, createContext, FEED_ORIGIN, FETCH_TIMEOUT_MS } from './env.ts';
import { handleMessage } from './router.ts';
import { migrate } from './store.ts';
import { evaluateTab, forgetTab, markLoading } from './tabs.ts';

const ctx = createContext({
  chrome,
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  locks: typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null,
  subtle: crypto.subtle,
  feedOrigin: FEED_ORIGIN,
  version: chrome.runtime.getManifest().version || BUILD_VERSION,
  languages: () => (typeof navigator !== 'undefined' ? navigator.languages : []),
  fetchTimeoutMs: FETCH_TIMEOUT_MS,
});

const ready: Promise<unknown> = migrate(ctx).catch((error: unknown) => {
  console.error('Benefits Scanner: storage migration failed', error);
});

const after = (task: () => Promise<unknown>): void => {
  ready
    .then(task)
    .catch((error: unknown) =>
      console.error('Benefits Scanner:', error instanceof Error ? error.message : error),
    );
};

chrome.runtime.onInstalled.addListener((details) => after(() => onInstalled(ctx, details)));
chrome.runtime.onStartup.addListener(() => after(() => Promise.all([syncIfStale(ctx), pruneTabStates(ctx)])));
chrome.alarms.onAlarm.addListener((alarm) => after(() => onAlarm(ctx, alarm)));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  ready
    .then(() => handleMessage(ctx, message, sender))
    .then(sendResponse, () => sendResponse({ ok: false, error: 'Internal error' }));
  return true;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') after(() => markLoading(ctx, tabId));
  if (changeInfo.status === 'complete') after(() => evaluateTab(ctx, tabId, tab.url, 'complete'));
  else if (changeInfo.url) after(() => evaluateTab(ctx, tabId, changeInfo.url, 'url'));
});
chrome.tabs.onActivated.addListener(({ tabId }) =>
  after(async () => {
    const tab = await chrome.tabs.get(tabId);
    await evaluateTab(ctx, tabId, tab.url, 'activated');
  }),
);
chrome.tabs.onRemoved.addListener((tabId) => after(() => forgetTab(ctx, tabId)));

// Worker wake without install/startup (e.g. after idle termination): catch up if the index is stale.
after(() => syncIfStale(ctx));
