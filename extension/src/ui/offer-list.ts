/** Offer list rendering shared by popup views. Text only; links open through the background. */
import type { PlatformDescriptor, UiLanguage } from '@benefits-scanner/schema';
import { formatDate, type Messages, t } from '../i18n/format.ts';
import type { OfferView, PlatformGroup } from '../shared/messages.ts';
import { button, el, setAccent } from './dom.ts';
import { availabilityKey, offerHeadline, offerText, type SendFn } from './offer.ts';
import { platformName } from './platforms.ts';

export interface OfferListContext {
  doc: Document;
  send: SendFn;
  lang: UiLanguage;
  messages: Messages;
  platforms: readonly PlatformDescriptor[];
  /** Offers showing their original Dutch text (per popup session). */
  originals: Set<string>;
  openOptions(): void;
  /** Called after save state changes (e.g. to refresh the Saved tab). */
  onSavedChange?(offer: OfferView, saved: boolean): void;
  announce(text: string): void;
}

function channelKey(offer: OfferView): string | null {
  const channels = offer.redemption?.channels ?? [];
  const online = channels.includes('online');
  const store = channels.includes('in_store');
  if (online && store) return 'offer.channel.both';
  if (online) return 'offer.channel.online';
  if (store) return 'offer.channel.in_store';
  return null;
}

function metaLines(ctx: OfferListContext, offer: OfferView): string[] {
  const m = ctx.messages;
  const lines: string[] = [];
  const channel = channelKey(offer);
  if (channel) lines.push(t(m, channel));
  if (offer.ordering?.startDate && offer.availabilityState === 'not_yet_open') {
    lines.push(t(m, 'offer.startsOn', { date: formatDate(ctx.lang, offer.ordering.startDate) }));
  } else if (offer.ordering?.endDate && offer.availabilityState !== 'closed') {
    lines.push(t(m, 'offer.endsOn', { date: formatDate(ctx.lang, offer.ordering.endDate) }));
  }
  if (offer.redemption?.expiresOn) {
    lines.push(t(m, 'offer.expiresOn', { date: formatDate(ctx.lang, offer.redemption.expiresOn) }));
  }
  return lines;
}

export function renderOfferCard(ctx: OfferListContext, offer: OfferView): HTMLLIElement {
  const { doc, messages: m } = ctx;
  const item = el(doc, 'li', { className: 'offer', dataset: { offerId: offer.id } });
  const merchant = el(doc, 'p', { className: 'offer-merchant', text: offer.merchantName });
  const headline = el(doc, 'p', { className: 'offer-headline' });
  const summary = el(doc, 'p', { className: 'offer-summary' });
  item.append(merchant, headline);

  const stateKey = availabilityKey(offer.availabilityState);
  if (stateKey) {
    item.append(
      el(doc, 'p', {
        className: 'offer-state',
        text: t(m, stateKey),
        dataset: { state: offer.availabilityState },
      }),
    );
  }
  const meta = metaLines(ctx, offer);
  if (meta.length) item.append(el(doc, 'p', { className: 'offer-meta', text: meta.join(' · ') }));

  let toggle: HTMLButtonElement | null = null;
  const paint = () => {
    const showOriginal = ctx.originals.has(offer.id);
    const text = offerText(offer, showOriginal);
    headline.textContent = offerHeadline(text, offer.merchantName);
    summary.textContent = text.summary ?? '';
    summary.hidden = !text.summary;
    if (toggle) {
      toggle.textContent = t(m, showOriginal ? 'offer.showTranslation' : 'offer.showOriginal');
      toggle.setAttribute('aria-pressed', String(showOriginal));
    }
  };
  const details = el(doc, 'details', { className: 'offer-details' }, [
    el(doc, 'summary', { text: t(m, 'offer.details') }),
    summary,
  ]);
  if (offer.summary || offer.original?.summary) item.append(details);

  if (offer.translated && offer.original) {
    toggle = button(doc, '', () => {
      if (ctx.originals.has(offer.id)) ctx.originals.delete(offer.id);
      else ctx.originals.add(offer.id);
      paint();
    });
    toggle.className = 'link-button';
    item.append(el(doc, 'p', { className: 'offer-note' }, [t(m, 'offer.translated'), ' · ', toggle]));
  }
  paint();

  const actions = el(doc, 'div', { className: 'offer-actions' });
  if (offer.needsSettings || !offer.url) {
    actions.append(
      button(doc, t(m, 'popup.needsSettingsCta'), () => ctx.openOptions(), { className: 'btn' }),
      el(doc, 'span', { className: 'offer-hint', text: t(m, 'offer.needsSettings') }),
    );
  } else {
    actions.append(
      button(
        doc,
        t(m, 'offer.open'),
        () => {
          ctx
            .send('openOffer', { offerId: offer.id })
            .then((res) => {
              if (!res.ok) ctx.announce(t(m, 'offer.needsSettings'));
            })
            .catch(() => ctx.announce(t(m, 'common.error')));
        },
        {
          className: 'btn primary',
          attrs: { 'aria-label': t(m, 'offer.openLabel', { merchant: offer.merchantName }) },
        },
      ),
    );
  }
  let saved = offer.saved;
  const save = button(doc, '', () => {
    save.disabled = true;
    ctx
      .send('setSaved', { offerId: offer.id, saved: !saved })
      .then((res) => {
        saved = res.saved;
        paintSave();
        ctx.onSavedChange?.(offer, saved);
      })
      .catch(() => ctx.announce(t(m, 'common.error')))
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
  actions.append(save);
  item.append(actions);
  return item;
}

export function renderGroups(ctx: OfferListContext, groups: readonly PlatformGroup[]): HTMLElement {
  const { doc } = ctx;
  const wrap = el(doc, 'div', { className: 'groups' });
  for (const group of groups) {
    if (group.offers.length === 0) continue;
    const accent = ctx.platforms.find((p) => p.id === group.platformId)?.accentColor;
    const section = el(doc, 'section', { className: 'group' });
    setAccent(section, accent);
    section.append(
      el(doc, 'h3', { className: 'group-title' }, [
        el(doc, 'span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }),
        el(doc, 'span', { text: platformName(ctx.platforms, group.platformId, ctx.lang) }),
        el(doc, 'span', { className: 'group-count', text: String(group.offers.length) }),
      ]),
    );
    const list = el(doc, 'ul', { className: 'offer-list' });
    for (const offer of group.offers) list.append(renderOfferCard(ctx, offer));
    section.append(list);
    wrap.append(section);
  }
  return wrap;
}
