/**
 * Toast rendering (pure DOM, no chrome.* access). The entry `toast.ts` wires it to the page and runtime.
 * Everything from the payload is untrusted text: rendered via textContent only.
 */
import { type Messages, t, tp } from '../i18n/format.ts';
import type { MessageMap, OfferView, ToastPayload } from '../shared/messages.ts';
import { button, el, setAccent } from '../ui/dom.ts';
import { brandMark } from '../ui/mark.ts';
import { availabilityKey, offerHeadline, offerText } from '../ui/offer.ts';
import { TOAST_CSS } from '../ui/toast-styles.ts';

export const MAX_OFFERS_PER_GROUP = 5;
export const TOAST_HOST_ID = 'benefits-scanner-toast-host-5c1e';

export interface ToastDeps {
  openOffer(offerId: string): Promise<MessageMap['openOffer']['res']>;
  setSaved(offerId: string, saved: boolean): Promise<MessageMap['setSaved']['res']>;
  dismiss(): Promise<unknown>;
  /** Offer ids whose original text is being shown (remembered for the page session). */
  originals: Set<string>;
}

export interface ToastHandle {
  host: HTMLElement;
  /** Shadow root, exposed for tests only; the real root is closed. */
  root: ShadowRoot;
  close(): void;
}

function applyStyles(doc: Document, root: ShadowRoot): void {
  try {
    const view = doc.defaultView as (Window & typeof globalThis) | null;
    if (!view) throw new Error('no view');
    const sheet = new view.CSSStyleSheet();
    sheet.replaceSync(TOAST_CSS);
    root.adoptedStyleSheets = [sheet];
    return;
  } catch {
    // Constructed stylesheets unavailable: fall back to a <style> element filled with static text.
  }
  const style = doc.createElement('style');
  style.textContent = TOAST_CSS;
  root.appendChild(style);
}

function renderOffer(
  doc: Document,
  offer: OfferView,
  payload: ToastPayload,
  deps: ToastDeps,
  status: HTMLElement,
): HTMLLIElement {
  const m: Messages = payload.messages;
  const item = el(doc, 'li', { className: 'offer' });
  const merchant = el(doc, 'p', { className: 'merchant', text: offer.merchantName });
  const benefit = el(doc, 'p', { className: 'benefit' });
  item.append(merchant, benefit);

  const stateKey = availabilityKey(offer.availabilityState);
  if (stateKey) {
    item.append(
      el(doc, 'p', { className: 'state', text: t(m, stateKey), dataset: { state: offer.availabilityState } }),
    );
  }

  let toggle: HTMLButtonElement | null = null;
  const paint = () => {
    const showOriginal = deps.originals.has(offer.id);
    benefit.textContent = offerHeadline(offerText(offer, showOriginal), offer.merchantName);
    if (toggle) {
      toggle.textContent = t(m, showOriginal ? 'offer.showTranslation' : 'offer.showOriginal');
      toggle.setAttribute('aria-pressed', String(showOriginal));
    }
  };
  if (offer.translated && offer.original) {
    toggle = button(doc, '', () => {
      if (deps.originals.has(offer.id)) deps.originals.delete(offer.id);
      else deps.originals.add(offer.id);
      paint();
    });
    toggle.className = 'link';
    item.append(el(doc, 'p', { className: 'note' }, [t(m, 'offer.translated'), ' · ', toggle]));
  }
  paint();

  const open = button(
    doc,
    t(m, 'offer.open'),
    () => {
      deps
        .openOffer(offer.id)
        .then((res) => {
          if (!res.ok) status.textContent = t(m, 'toast.openFailed');
        })
        .catch(() => {
          status.textContent = t(m, 'common.error');
        });
    },
    {
      className: 'btn primary',
      attrs: { 'aria-label': t(m, 'offer.openLabel', { merchant: offer.merchantName }) },
    },
  );

  let saved = offer.saved;
  const save = button(doc, '', () => {
    const next = !saved;
    save.disabled = true;
    deps
      .setSaved(offer.id, next)
      .then((res) => {
        saved = res.saved;
        paintSave();
      })
      .catch(() => {
        status.textContent = t(m, 'common.error');
      })
      .finally(() => {
        save.disabled = false;
      });
  });
  save.className = 'btn';
  save.setAttribute('aria-label', t(m, 'offer.saveLabel', { merchant: offer.merchantName }));
  const paintSave = () => {
    save.textContent = t(m, saved ? 'offer.saved' : 'offer.save');
    save.setAttribute('aria-pressed', String(saved));
  };
  paintSave();

  item.append(el(doc, 'div', { className: 'actions' }, [open, save]));
  return item;
}

/** Build the toast into a new host element (not yet attached). */
export function renderToast(doc: Document, payload: ToastPayload, deps: ToastDeps): ToastHandle {
  const m: Messages = payload.messages;
  const host = doc.createElement('div');
  host.id = TOAST_HOST_ID;
  const root = host.attachShadow({ mode: 'closed' });
  applyStyles(doc, root);

  const close = () => {
    host.remove();
    deps.dismiss().catch(() => {
      // Closing works offline too.
    });
  };

  const section = el(doc, 'section', {
    className: 'toast',
    attrs: { role: 'region', 'aria-label': t(m, 'toast.region'), lang: payload.language },
  });
  const title = el(doc, 'h2', {
    className: 'title',
    text: t(m, 'toast.title', { hostname: payload.hostname }),
  });
  const closeButton = button(doc, '×', close, {
    className: 'close',
    attrs: { 'aria-label': t(m, 'toast.closeLabel'), title: t(m, 'toast.closeLabel') },
  });
  section.append(el(doc, 'div', { className: 'head' }, [brandMark(doc), title, closeButton]));

  const status = el(doc, 'p', { className: 'msg', attrs: { role: 'status', 'aria-live': 'polite' } });

  for (const group of payload.groups) {
    if (group.offers.length === 0) continue;
    const shown = group.offers.slice(0, MAX_OFFERS_PER_GROUP);
    const more = Math.max(0, group.more) + (group.offers.length - shown.length);
    const block = el(doc, 'div', { className: 'group' });
    setAccent(block, group.accentColor);
    const heading = el(doc, 'h3', { className: 'platform' }, [
      el(doc, 'span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }),
      el(doc, 'span', { text: group.platformName }),
    ]);
    const list = el(doc, 'ul');
    for (const offer of shown) list.append(renderOffer(doc, offer, payload, deps, status));
    block.append(heading, list);
    if (more > 0)
      block.append(
        el(doc, 'p', { className: 'more', text: tp(m, payload.language, 'toast.moreInExtension', more) }),
      );
    section.append(block);
  }
  section.append(status);

  section.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
  });

  root.append(section);
  return { host, root, close };
}
