import { readFileSync } from 'node:fs';
import type {
  HttpRequest,
  HttpResponse,
  Logger,
  PreviousOffer,
  RunContext,
  Transport,
} from '@benefits-scanner/backend/contract';

export const HOST = 'https://tenant.benefitsatwork.be';
export const SECRETS = {
  BENEFITSATWORK_EMAIL: 'user@example.invalid',
  BENEFITSATWORK_PASSWORD: 'not-a-real-password',
  BENEFITSATWORK_HOST: HOST,
};

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  challenge?: boolean;
}

export type Route = (req: HttpRequest, path: string) => Reply | Error | undefined;

export function fakeTransport(route: Route): Transport & { calls: HttpRequest[] } {
  const calls: HttpRequest[] = [];
  const usage = { requests: 0, bytes: 0 };
  return {
    calls,
    usage,
    async request(req: HttpRequest): Promise<HttpResponse> {
      calls.push(req);
      usage.requests++;
      const url = new URL(req.url);
      const reply = route(req, url.pathname + url.search);
      if (reply instanceof Error) throw reply;
      if (!reply) throw new Error(`unexpected request ${req.method ?? 'GET'} ${url.pathname}${url.search}`);
      const body = reply.body ?? '';
      usage.bytes += body.length;
      return {
        url: req.url,
        status: reply.status ?? 200,
        headers: reply.headers ?? {},
        body,
        bytes: body.length,
        sha256: '0'.repeat(64),
        notModified: false,
        challenge: reply.challenge ?? false,
        replayed: false,
      };
    },
  };
}

export function memoryLogger(): Logger & { lines: { level: string; msg: string; data?: unknown }[] } {
  const lines: { level: string; msg: string; data?: unknown }[] = [];
  const at = (level: string) => (msg: string, data?: Record<string, unknown>) => {
    lines.push({ level, msg, data });
  };
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export const NOW = new Date('2026-12-30T04:00:00.000Z');

export function context(
  http: Transport,
  previous: PreviousOffer[] = [],
  log: Logger = memoryLogger(),
): RunContext {
  return {
    http,
    secrets: SECRETS,
    previous: {
      offers: new Map(previous.map((p) => [p.localId, p])),
      lastGoodCount: previous.length,
      lastGoodCategories: {},
    },
    log,
    now: () => NOW,
    signal: new AbortController().signal,
    dueSources: ['catalogue'],
    runUuid: 'test-run',
  };
}

// ---------------------------------------------------------------------------------------------
// Synthetic pages (same markup as the live portal, trimmed)

export function page(inner: string, lang = 'nl'): string {
  return `<!DOCTYPE html><html lang="${lang}"><head><title>Tenant</title>
<script>window.cbg3PlatformLanguage = "${lang}"; var cbg3IsUser = true;</script></head>
<body><main id="main-content" class="row">${inner}</main></body></html>`;
}

export function navPage(categories: { id: number; label: string }[], lang = 'nl'): string {
  const items = categories
    .map(
      (
        c,
      ) => `<li><a href="/overview/${c.id}" class="" data-flyout-id="cbg3-nav--id-${c.id}"><span>${c.label}</span></a>
<div class="cbg3-flyout"><a href="/overview/${c.id}">alle aanbiedingen ${c.label}</a></div></li>`,
    )
    .join('\n');
  return `<!DOCTYPE html><html lang="${lang}"><head><script>window.cbg3PlatformLanguage = "${lang}";</script></head>
<body><nav id="cbg3-navigation-globalnav"><ul class="cbg3-navigation--level-1">${items}</ul></nav>
<main id="main-content"><h1>Aanbiedingen</h1></main></body></html>`;
}

export interface CardSpec {
  id: string;
  name: string;
  sub?: number;
  logo?: string;
  discount?: string;
  copy?: string;
  extraClass?: string;
}

export function card(c: CardSpec): string {
  const path = `/offer/${c.id}/cat/${c.sub ?? 1000}`;
  const logo = c.logo ?? `https://cdn.mitarbeiterangebote.de/v1/brand/logo/${c.id}.png`;
  const alt = `Naar&#x20;het&#x20;voordeel&#x20;${c.name.replace(/ /g, '&#x20;')}`;
  return `<div class="cbg3-list-item${c.extraClass ? ` ${c.extraClass}` : ' '}" data-id="${c.id}" data-zipcode="">
  <div class="row cbg3-list-item--container">
    <div class="columns small-4 cbg3-offerlistitem--supplierlogo"><a href="${path}" tabindex="-1">
      <img data-original="${logo}" alt="${alt}" data-fallback-src="/img/banner/fallback.png"></a></div>
    <div class="columns small-8"><a href="${path}"><h3 class="notMobile">${c.name}<span> - </span></h3></a>
      <p class="cbg3-list-item--copy">${c.copy ?? `Teaser ${c.name}`}</p>
      <div class="cbg3-list-item--discount"><span class="cbg3-discount-and-location--uppercase">${c.discount ?? '10% korting'}</span></div>
    </div>
  </div>
</div>`;
}

export function overviewPage(categoryId: number, cards: CardSpec[]): string {
  return page(`<input id="cbg3-category-id" type="hidden" value="${categoryId}"/>
<h1 class="sr-only">Alle aanbiedingen in de categorie</h1>
<div id="9${categoryId}" class="cbg3-accordion"><h2>Sub <span>(${cards.length})</span></h2>
${cards.map(card).join('\n')}</div>`);
}

export interface DetailSpec {
  id: string;
  name: string;
  claim?: string;
  benefit?: string;
  description?: string;
  ctas?: string[];
  links?: string[];
  saleOption?: string;
}

export function detailPage(d: DetailSpec): string {
  const enc = (url: string) => url.replace(/:/g, '&#x3A;').replace(/\//g, '&#x2F;');
  return page(`<div class="columns small-12 large-9 cbg3-offer">
<div class="cbg3-content cbg3-offer-mobile"><div class="cbg3-offer-content cbg3-text">
  <div class="cbg3-text-claim"><h3>${d.claim ?? `Claim ${d.name}`}</h3>
    <div class="cbg3-list-item--bookmark"><button type="button" data-id="${d.id}"></button></div></div>
  <div class="cbg3-discount-and-location"><p><strong><span class="cbg3-discount-and-location--uppercase">${
    d.benefit ?? '10% korting'
  }</span></strong></p></div>
</div></div>
<div class="cbg3-content"><h1>${d.name}</h1>
<div class="cbg3-offer-content cbg3-text cbg3-offer--standard"><div class="row">
  <div class="small-12 medium-4 cbg3-offer-content--item cbg3-offer-content--left-sidebar"><h2>${d.benefit ?? '10% korting'}</h2></div>
  <div class="small-12 medium-8 cbg3-offer-content--item"><p>${d.description ?? `Over ${d.name}.`}</p>
  ${(d.links ?? []).map((u) => `<p><a href="${u}" target="_blank">site</a></p>`).join('')}</div>
</div></div></div></div>
<div class="columns small-12 large-3"><div class="cbg3-salesoption" id="saleoptions"><h2>Kortingswijze(n)</h2>
  <div class="cbg3-salesoption--item"><h3><strong>${d.saleOption ?? 'Online'}</strong></h3>
  ${(d.ctas ?? []).map((u) => `<button class="referrerShopButton" data-href="${enc(u)}">Naar de shop</button>`).join('')}
  </div></div></div>
<form><input type="hidden" name="offerData[offerId]" value="${d.id}"/></form>`);
}

export const LOGIN_OK: Reply & { status: number; headers: Record<string, string>; body: string } = {
  status: 302,
  headers: {
    location: '/',
    'set-cookie':
      'CBG3FE=session-value; expires=Thu, 31 Dec 2026 04:00:00 GMT; Max-Age=86400; path=/; HttpOnly',
  },
  body: '',
};
