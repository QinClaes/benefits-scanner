/**
 * Injected on demand (scripting.executeScript, isolated world) as an IIFE bundle.
 * Defines `globalThis.__benefitsScannerToast(payload)`; the background then calls it with a ToastPayload.
 * Reads nothing from the page: it only attaches its own host element.
 */
import type { MessageMap, MessageType, ToastPayload } from '../shared/messages.ts';
import { renderToast, TOAST_HOST_ID, type ToastDeps, type ToastHandle } from './toast-view.ts';

type ToastFn = (payload: ToastPayload) => void;

interface ToastGlobal {
  __benefitsScannerToast?: ToastFn;
  __benefitsScannerToastState?: { current: ToastHandle | null; originals: Set<string> };
}

async function request<T extends MessageType>(
  type: T,
  payload: MessageMap[T]['req'],
): Promise<MessageMap[T]['res']> {
  const reply = (await chrome.runtime.sendMessage({ type, payload })) as
    | { ok: true; data: MessageMap[T]['res'] }
    | { ok: false; error: string }
    | undefined;
  if (!reply) throw new Error('No response from background');
  if (!reply.ok) throw new Error(reply.error);
  return reply.data;
}

export function installToast(
  scope: ToastGlobal,
  doc: Document,
  deps?: Omit<ToastDeps, 'originals'>,
): ToastFn {
  if (scope.__benefitsScannerToast) return scope.__benefitsScannerToast;
  const state = scope.__benefitsScannerToastState ?? { current: null, originals: new Set<string>() };
  scope.__benefitsScannerToastState = state;
  const runtime: Omit<ToastDeps, 'originals'> = deps ?? {
    openOffer: (offerId) => request('openOffer', { offerId }),
    setSaved: (offerId, saved) => request('setSaved', { offerId, saved }),
    dismiss: () => request('dismissToast', {}),
  };

  const show: ToastFn = (payload) => {
    state.current?.host.remove();
    state.current = null;
    doc.getElementById(TOAST_HOST_ID)?.remove();
    if (!payload || !Array.isArray(payload.groups) || payload.groups.every((g) => g.offers.length === 0))
      return;
    const handle = renderToast(doc, payload, {
      ...runtime,
      originals: state.originals,
      dismiss: () => {
        if (state.current === handle) state.current = null;
        return runtime.dismiss();
      },
    });
    state.current = handle;
    doc.documentElement.appendChild(handle.host);
  };
  scope.__benefitsScannerToast = show;
  return show;
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime?.id) {
  installToast(globalThis as ToastGlobal, document);
}
