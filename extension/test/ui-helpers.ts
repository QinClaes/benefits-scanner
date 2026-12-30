import { JSDOM } from 'jsdom';
import type { MessageMap, MessageType, OfferView, Settings, StatusResponse } from '../src/shared/messages.ts';
import { DEFAULT_SETTINGS } from '../src/shared/messages.ts';

export function dom(html = '<!doctype html><html><head></head><body><main id="app"></main></body></html>') {
  const jsdom = new JSDOM(html, { pretendToBeVisual: true, url: 'https://example.test/' });
  const { window } = jsdom;
  const doc = window.document;
  return { window, doc, root: doc.getElementById('app') as HTMLElement };
}

export function offer(overrides: Partial<OfferView> = {}): OfferView {
  return {
    id: 'cera:sku:1',
    platformId: 'cera',
    merchantName: 'Foot Locker',
    logoUrl: null,
    title: 'Foot Locker: 15% korting',
    benefit: '15% korting',
    summary: 'Alleen in Belgische winkels.',
    categories: ['Mode'],
    type: 'discount',
    url: 'https://voordelen.cera.coop/foot-locker-1',
    needsSettings: false,
    availability: null,
    availabilityState: 'listed',
    ordering: null,
    redemption: null,
    eligibility: [],
    practical: [],
    translated: false,
    original: null,
    saved: false,
    ...overrides,
  };
}

export function status(overrides: Partial<StatusResponse> = {}): StatusResponse {
  return {
    version: '0.1.0',
    hostPermission: true,
    indexReceivedAt: '2026-12-30T08:00:00Z',
    platforms: [],
    ...overrides,
  };
}

type Handlers = { [T in MessageType]?: (payload: MessageMap[T]['req']) => MessageMap[T]['res'] };

export interface FakeSend {
  <T extends MessageType>(type: T, payload: MessageMap[T]['req']): Promise<MessageMap[T]['res']>;
  calls: Array<{ type: MessageType; payload: unknown }>;
}

/** Fake `send()` backed by a mutable settings object; override any handler. */
export function fakeSend(
  initial: Partial<Settings> = {},
  handlers: Handlers = {},
): FakeSend & { settings: Settings } {
  const settings: Settings = { ...DEFAULT_SETTINGS, ...initial };
  const calls: FakeSend['calls'] = [];
  const defaults: Handlers = {
    getSettings: () => ({ ...settings }),
    setSettings: ({ patch }) => Object.assign(settings, patch) && { ...settings },
    getStatus: () => status(),
    syncNow: () => status(),
    getTabMatches: () => ({ hostname: 'example.be', groups: [] }),
    search: () => ({ groups: [], total: 0 }),
    getSaved: () => ({ groups: [] }),
    setSaved: ({ saved }) => ({ saved }),
    openOffer: () => ({ ok: true }),
    dismissToast: () => ({ ok: true }),
    resetAll: () => Object.assign(settings, DEFAULT_SETTINGS) && { ...settings },
  };
  const fn = (async (type: MessageType, payload: unknown) => {
    calls.push({ type, payload });
    const handler = (handlers[type] ?? defaults[type]) as ((p: unknown) => unknown) | undefined;
    if (!handler) throw new Error(`unexpected ${type}`);
    return handler(payload);
  }) as FakeSend & { settings: Settings };
  fn.calls = calls;
  fn.settings = settings;
  return fn;
}

/** Let pending promise chains settle. */
export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

export const MALICIOUS = '<img src=x onerror="globalThis.__pwned=1">';
