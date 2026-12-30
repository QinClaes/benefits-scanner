/**
 * Pure parsers for Benefits@Work HTML (selectors recorded in docs/platforms/benefitsatwork.md).
 * No I/O; every function takes a body/response and returns plain data.
 */
import { safeHttpsUrl, safeRelativePath } from '@benefits-scanner/schema';
import {
  attr,
  byId,
  collapse,
  type Document,
  type Element,
  find,
  findAll,
  hasClass,
  ownText,
  parentElement,
  parseHtml,
  textOf,
} from './html.ts';

export const LOGO_ORIGIN = 'https://cdn.mitarbeiterangebote.de';

/** Category ids known on 2026-12-30 (fallback when the navigation can't be parsed). */
export const KNOWN_CATEGORIES: readonly { id: number; label: string }[] = Object.freeze([
  { id: 23, label: 'Reizen' },
  { id: 35, label: 'Mode' },
  { id: 36, label: 'Ontspanning' },
  { id: 1740, label: 'Sport' },
  { id: 2814, label: 'Vouchers' },
  { id: 42, label: 'Tickets' },
  { id: 37, label: 'Wonen' },
  { id: 4428, label: 'Food' },
  { id: 38, label: 'Elektro' },
  { id: 2795, label: 'Mobiliteit' },
  { id: 41, label: 'Regionaal' },
]);
export const TICKETS_CATEGORY_ID = 42;

// ---------------------------------------------------------------------------------------------
// Responses

export interface PageResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  challenge?: boolean;
}

export type LoginResult = { ok: true; cookie: string } | { ok: false; message: string };

/** Value of the CBG3FE cookie in a (newline-joined) set-cookie header, or null. */
export function sessionCookie(headers: Record<string, string>): string | null {
  const raw = headers['set-cookie'];
  if (!raw) return null;
  for (const line of raw.split('\n')) {
    const match = /^\s*CBG3FE=([^;\s]*)/.exec(line);
    const value = match?.[1];
    if (value && value !== 'deleted') return value;
  }
  return null;
}

function locationPath(headers: Record<string, string>): string | null {
  const location = headers.location?.trim();
  if (!location) return null;
  try {
    const url = new URL(location, 'https://tenant.invalid');
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

const isLoginPath = (path: string | null): boolean => path !== null && /^\/login(?:[/?#]|$)/.test(path);
const isRootPath = (path: string | null): boolean => path === '/' || (path?.startsWith('/?') ?? false);

/** Short, body-free login error text from `.cbg3-form--error` (never the submitted values). */
export function loginErrorText(body: string): string | null {
  if (!body) return null;
  const doc = parseHtml(body);
  const form = byId(doc, 'cbg-login--form');
  const scope = form ?? byId(doc, 'main-content') ?? doc;
  const errors = findAll(scope, (el) => hasClass(el, 'cbg3-form--error'));
  const flagged = errors.filter((el) => {
    const item = parentElement(el);
    return item !== null && hasClass(item, 'error');
  });
  const texts = [...new Set((flagged.length > 0 ? flagged : errors).map((el) => textOf(el)).filter(Boolean))];
  return texts.length > 0 ? texts.join(' / ').slice(0, 200) : null;
}

/** Success = 302 to "/" (or "/?…") plus a CBG3FE cookie. Anything else is a failure. */
export function parseLogin(res: PageResponse): LoginResult {
  const path = locationPath(res.headers);
  const cookie = sessionCookie(res.headers);
  if (res.status === 302 && isRootPath(path) && cookie) return { ok: true, cookie };
  const error = res.status === 200 ? loginErrorText(res.body) : null;
  const location = path === null ? '-' : path.split('?')[0];
  return {
    ok: false,
    message: `login failed: status=${res.status} location=${location} error=${error ? JSON.stringify(error) : 'none'}${
      res.status === 302 && !cookie ? ' (no session cookie)' : ''
    }`,
  };
}

export type PageVerdict = 'ok' | 'session_lost' | 'blocked' | 'redirected' | 'error';

/**
 * Authenticated pages are served either as 200 or — a platform quirk — as `302 Location: /` that still
 * carries the full requested page. Both count as "ok" when the body is a logged-in page.
 */
export function classifyPage(res: PageResponse): PageVerdict {
  const path = locationPath(res.headers);
  if (isLoginPath(path)) return 'session_lost';
  if (res.challenge) return 'blocked';
  // An unknown/expired cookie is answered with a WAF-style 403 ("Request forbidden by administrative rules").
  if (res.status === 403 && res.body.includes('forbidden by administrative rules')) return 'session_lost';
  if (res.status === 403 || res.status === 429) return 'blocked';
  const body = res.body;
  if (body.includes('id="cbg-login--form"') || /cbg3IsUser\s*=\s*false/.test(body)) return 'session_lost';
  const page = body.includes('id="main-content"');
  if (res.status === 200) return page ? 'ok' : 'error';
  if (res.status >= 300 && res.status < 400) return page && isRootPath(path) ? 'ok' : 'redirected';
  return 'error';
}

/** Platform UI language of a page (`window.cbg3PlatformLanguage` or `<html lang>`), or null. */
export function pageLanguage(body: string): string | null {
  const match =
    /cbg3PlatformLanguage\s*=\s*"([a-z]{2})"/.exec(body) ?? /<html[^>]*\slang="([a-z]{2})/i.exec(body);
  return match?.[1] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Navigation

export interface NavCategory {
  id: number;
  label: string;
}

const OVERVIEW_HREF = /^\/overview\/(\d{1,9})$/;

/** Top-level categories from the main navigation (`a[href="/overview/<id>"][data-flyout-id]`). */
export function parseNavigationCategories(html: string): NavCategory[] {
  const doc = parseHtml(html);
  const nav = byId(doc, 'cbg3-navigation-globalnav') ?? byId(doc, 'cbg3-navigation') ?? doc;
  const out: NavCategory[] = [];
  const seen = new Set<number>();
  for (const a of findAll(nav, (el) => el.tagName === 'a' && attr(el, 'data-flyout-id') !== null)) {
    const match = OVERVIEW_HREF.exec(attr(a, 'href') ?? '');
    if (!match) continue;
    const id = Number(match[1]);
    const label = textOf(a).slice(0, 100);
    if (!label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Overview cards

export interface OverviewCard {
  offerId: string;
  /** `/offer/<offerId>/cat/<subCategoryId>` */
  path: string;
  name: string | null;
  logoUrl: string | null;
  /** Card discount line, e.g. "10% korting". */
  discount: string | null;
  /** Card teaser copy. */
  copy: string | null;
  pass: 1 | 2 | 3;
}

export interface Overview {
  /** Value of `#cbg3-category-id`, when present. */
  categoryId: number | null;
  /** True when `<main id="main-content">` was found. */
  hasMain: boolean;
  cards: OverviewCard[];
}

const NAME_PREFIX = /^(?:to the offer|naar het voordeel|vers l['’]offre|zum angebot)\s+/i;
const offerHref = (id?: string): RegExp => new RegExp(`^/offer/(${id ?? '\\d{1,12}'})/cat/(\\d{1,12})$`);

function cleanName(value: string | null): string | null {
  if (value === null) return null;
  const name = collapse(value.replace(NAME_PREFIX, '')).slice(0, 200);
  return name.length > 0 ? name : null;
}

function nameNear(scope: Element): string | null {
  const img = find(scope, (el) => el.tagName === 'img' && NAME_PREFIX.test(attr(el, 'alt') ?? ''));
  if (img) return cleanName(attr(img, 'alt'));
  const h3 = find(scope, (el) => el.tagName === 'h3');
  if (h3) {
    const name = cleanName(ownText(h3) || textOf(h3));
    if (name) return name;
  }
  const labelled = find(scope, (el) =>
    NAME_PREFIX.test(attr(el, 'title') ?? attr(el, 'aria-label') ?? attr(el, 'alt') ?? ''),
  );
  if (labelled)
    return cleanName(attr(labelled, 'title') ?? attr(labelled, 'aria-label') ?? attr(labelled, 'alt'));
  return null;
}

function logoIn(scope: Element): string | null {
  for (const img of findAll(scope, (el) => el.tagName === 'img')) {
    for (const name of ['data-original', 'src']) {
      const value = attr(img, name);
      if (value?.startsWith(`${LOGO_ORIGIN}/`)) {
        const url = safeHttpsUrl(value, [LOGO_ORIGIN]);
        if (url) return url;
      }
    }
  }
  return null;
}

function textIn(scope: Element, className: string, max: number): string | null {
  const el = find(scope, (e) => hasClass(e, className));
  if (!el) return null;
  const text = textOf(el, (e) => hasClass(e, 'hide')).slice(0, max);
  return text.length > 0 ? text : null;
}

function linkFor(scope: Element, offerId?: string): { offerId: string; path: string } | null {
  const pattern = offerHref(offerId);
  for (const a of findAll(scope, (el) => el.tagName === 'a')) {
    const href = attr(a, 'href') ?? '';
    const match = pattern.exec(href);
    if (match?.[1] && safeRelativePath(href)) return { offerId: match[1], path: href };
  }
  return null;
}

function mentionsOtherOffer(scope: Element, offerId: string): boolean {
  const pattern = offerHref();
  return findAll(scope, (el) => el.tagName === 'a').some((a) => {
    const id = pattern.exec(attr(a, 'href') ?? '')?.[1];
    return id !== undefined && id !== offerId;
  });
}

function mainOf(doc: Document): Element | null {
  return byId(doc, 'main-content');
}

/**
 * Three passes over `<main id="main-content">`, dedupe by offer id (first wins):
 * 1. `.cbg3-list-item[data-id]` cards, 2. `[data-wt-teaser-tracking]` banners ("521": "<Name> -AN<id>"),
 * 3. any remaining `a[href^="/offer/<id>/cat/"]`.
 */
export function parseOverview(html: string): Overview {
  const doc = parseHtml(html);
  const main = mainOf(doc);
  const hidden = main ? byId(main, 'cbg3-category-id') : null;
  const declared = hidden ? Number(attr(hidden, 'value')) : Number.NaN;
  const overview: Overview = {
    categoryId: Number.isInteger(declared) ? declared : null,
    hasMain: main !== null,
    cards: [],
  };
  if (!main) return overview;
  const seen = new Set<string>();
  const push = (card: OverviewCard): void => {
    if (seen.has(card.offerId)) return;
    seen.add(card.offerId);
    overview.cards.push(card);
  };

  for (const item of findAll(main, (el) => hasClass(el, 'cbg3-list-item') && attr(el, 'data-id') !== null)) {
    const offerId = attr(item, 'data-id') ?? '';
    if (!/^\d{1,12}$/.test(offerId) || seen.has(offerId)) continue;
    const link = linkFor(item, offerId);
    if (!link) continue;
    push({
      offerId,
      path: link.path,
      name: nameNear(item),
      logoUrl: logoIn(item),
      discount: textIn(item, 'cbg3-list-item--discount', 300),
      copy: textIn(item, 'cbg3-list-item--copy', 1000),
      pass: 1,
    });
  }

  for (const banner of findAll(main, (el) => attr(el, 'data-wt-teaser-tracking') !== null)) {
    let label: unknown;
    try {
      const tracking = JSON.parse(attr(banner, 'data-wt-teaser-tracking') ?? '') as {
        ck?: Record<string, unknown>;
      };
      label = tracking.ck?.['521'];
    } catch {
      continue;
    }
    const match = typeof label === 'string' ? /^(.*?)\s*-AN(\d{1,12})\b/.exec(label) : null;
    if (!match?.[2] || seen.has(match[2])) continue;
    const link = linkFor(banner, match[2]);
    if (!link) continue;
    push({
      offerId: match[2],
      path: link.path,
      name: cleanName(match[1] ?? null),
      logoUrl: null,
      discount: null,
      copy: null,
      pass: 2,
    });
  }

  for (const a of findAll(main, (el) => el.tagName === 'a')) {
    const href = attr(a, 'href') ?? '';
    const match = offerHref().exec(href);
    const offerId = match?.[1];
    if (!offerId || seen.has(offerId) || !safeRelativePath(href)) continue;
    let name = cleanName(attr(a, 'title') ?? attr(a, 'aria-label'));
    let scope: Element | null = a;
    // Walk up to the nearest container that is still about this offer only (never borrow a neighbour's name).
    for (let depth = 0; !name && scope && depth < 4 && !mentionsOtherOffer(scope, offerId); depth++) {
      name = nameNear(scope);
      scope = parentElement(scope);
    }
    push({ offerId, path: href, name, logoUrl: null, discount: null, copy: null, pass: 3 });
  }
  return overview;
}

// ---------------------------------------------------------------------------------------------
// Detail page

export interface Detail {
  /** `offerData[offerId]` hidden input (or bookmark data-id) — proves this is the requested offer. */
  offerId: string | null;
  name: string | null;
  /** `.cbg3-text-claim h3` headline. */
  claim: string | null;
  benefit: string | null;
  summary: string | null;
  /** Absolute URLs of the "to the shop" CTAs (`[data-href]` within main). */
  ctaUrls: string[];
  /** Other absolute `a[href]` links within main (fallback). */
  linkUrls: string[];
  /** Text of the sale options sidebar (used for voucher wording). */
  saleOptions: string;
}

const SUMMARY_MAX = 1000;

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const absoluteUrl = (value: string | null): string | null =>
  value && /^https?:\/\//i.test(value.trim()) ? value.trim() : null;

export function parseDetail(html: string): Detail {
  const doc = parseHtml(html);
  const main = mainOf(doc);
  const detail: Detail = {
    offerId: null,
    name: null,
    claim: null,
    benefit: null,
    summary: null,
    ctaUrls: [],
    linkUrls: [],
    saleOptions: '',
  };
  if (!main) return detail;

  const idInput = find(main, (el) => el.tagName === 'input' && attr(el, 'name') === 'offerData[offerId]');
  const bookmarkBox = find(main, (el) => hasClass(el, 'cbg3-list-item--bookmark'));
  const bookmark = bookmarkBox ? find(bookmarkBox, (el) => attr(el, 'data-id') !== null) : null;
  const id = idInput ? attr(idInput, 'value') : bookmark ? attr(bookmark, 'data-id') : null;
  detail.offerId = id && /^\d{1,12}$/.test(id) ? id : null;

  const h1 = find(main, (el) => el.tagName === 'h1' && !hasClass(el, 'sr-only'));
  detail.name = h1 ? textOf(h1).slice(0, 200) || null : null;

  const claimBox = find(main, (el) => hasClass(el, 'cbg3-text-claim'));
  const claim = claimBox ? find(claimBox, (el) => el.tagName === 'h3') : null;
  detail.claim = claim ? textOf(claim).slice(0, 300) || null : null;

  const discount = find(main, (el) => hasClass(el, 'cbg3-discount-and-location'));
  const parts = discount
    ? findAll(
        discount,
        (el) => hasClass(el, 'cbg3-discount-and-location--uppercase') && !hasClass(el, 'hide'),
        (el) => hasClass(el, 'hide'),
      ).map((el) => textOf(el))
    : [];
  let benefit = collapse(parts.filter(Boolean).join(' '));
  if (!benefit) {
    const sidebar = find(main, (el) => hasClass(el, 'cbg3-offer-content--left-sidebar'));
    const h2 = sidebar ? find(sidebar, (el) => el.tagName === 'h2') : null;
    benefit = h2 ? textOf(h2) : '';
  }
  detail.benefit = benefit ? benefit.slice(0, 300) : null;

  const standard = find(main, (el) => hasClass(el, 'cbg3-offer--standard'));
  const body = standard
    ? find(
        standard,
        (el) => hasClass(el, 'cbg3-offer-content--item') && !hasClass(el, 'cbg3-offer-content--left-sidebar'),
      )
    : null;
  if (body) {
    const text = collapse(
      findAll(body, (el) => el.tagName === 'p' || el.tagName === 'li')
        .filter((el) => !findAll(el, (c) => c.tagName === 'p' || c.tagName === 'li').length)
        .map((el) => textOf(el))
        .filter(Boolean)
        .join(' '),
    );
    detail.summary = text ? truncate(text, SUMMARY_MAX) : null;
  }

  const ctas = new Set<string>();
  for (const el of findAll(main, (e) => attr(e, 'data-href') !== null)) {
    const url = absoluteUrl(attr(el, 'data-href'));
    if (url) ctas.add(url);
  }
  detail.ctaUrls = [...ctas];
  const links = new Set<string>();
  for (const a of findAll(main, (e) => e.tagName === 'a')) {
    const url = absoluteUrl(attr(a, 'href'));
    if (url && !ctas.has(url)) links.add(url);
  }
  detail.linkUrls = [...links];

  const sales = byId(main, 'saleoptions') ?? find(doc, (el) => hasClass(el, 'cbg3-salesoption'));
  detail.saleOptions = sales ? textOf(sales).slice(0, 2000) : '';
  return detail;
}
