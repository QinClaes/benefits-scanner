/**
 * Benefits@Work ingest adapter (docs/platforms/benefitsatwork.md).
 *
 * Flow: login → home (navigation, UI language) → one overview per top-level category → detail pages
 * (incremental) → normalised offers. Every request goes through ctx.http with `archive: false`: all
 * logged-in pages embed the account holder's name and e-mail (header menu + analytics data layer), and
 * the login POST carries the credentials, so nothing from this platform may land in the raw archive.
 * The flip side is that B@W runs cannot be replayed.
 */
import {
  AdapterError,
  type AdapterResult,
  type Budgets,
  type DomainCandidate,
  type HttpRequest,
  type HttpResponse,
  type PlanContext,
  type PlatformAdapter,
  type PreviousOffer,
  type RunContext,
  type ScrapedOffer,
  type SourceCoverage,
  TransportError,
} from '@benefits-scanner/backend/contract';
import { LIMITS, type OfferType } from '@benefits-scanner/schema';
import overridesJson from '../overrides.json' with { type: 'json' };
import { extractDomains } from './domains.ts';
import {
  compareDetailNeed,
  DETAIL_VERSION,
  type DetailReason,
  detailReason,
  fingerprintOf,
  type OfferState,
  readState,
} from './incremental.ts';
import { loadOverrides, type OverrideEntry, sameName } from './overrides.ts';
import {
  classifyPage,
  type Detail,
  KNOWN_CATEGORIES,
  LOGO_ORIGIN,
  type NavCategory,
  type OverviewCard,
  pageLanguage,
  parseDetail,
  parseLogin,
  parseNavigationCategories,
  parseOverview,
  TICKETS_CATEGORY_ID,
} from './parse.ts';

export const PLATFORM_ID = 'benefitsatwork';
export const SOURCE_KEY = 'catalogue';
export const SOURCE_LANGUAGE = 'nl';
const DUE_AFTER_MS = 6 * 86_400_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Requests kept free for overviews, the language switch and its restore. */
const RESERVED_REQUESTS = 30;
const HOST_PATTERN = /^https:\/\/[a-z0-9][a-z0-9-]*\.benefitsatwork\.be$/;
const SECRET_KEYS = ['BENEFITSATWORK_EMAIL', 'BENEFITSATWORK_PASSWORD', 'BENEFITSATWORK_HOST'];

const BUDGETS: Budgets = {
  maxRequests: 1500,
  // Detail pages are ~230 KB of HTML each; a first full run fetches ~1 000 of them.
  maxBytes: 600 * 1024 * 1024,
  maxDurationMs: 50 * 60_000,
  perOrigin: { concurrency: 2, minIntervalMs: 500 },
};

const BASE_HEADERS: Record<string, string> = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'nl,en;q=0.9',
};

const VOUCHER_WORDING = /\be-?vouchers?\b|\bcadeaubon(?:nen)?\b|\bcadeaukaart(?:en)?\b|\bgift ?cards?\b/i;

/** Tenant origin from secrets; throws AdapterError('config') unless it is a benefitsatwork.be subdomain. */
export function tenantHost(secrets: Readonly<Record<string, string>>): string {
  const host = (secrets.BENEFITSATWORK_HOST ?? '').trim().replace(/\/$/, '').toLowerCase();
  if (!HOST_PATTERN.test(host)) {
    throw new AdapterError('config', 'BENEFITSATWORK_HOST must look like https://<tenant>.benefitsatwork.be');
  }
  return host;
}

export function resolveOrigins(secrets: Record<string, string>): string[] {
  return [tenantHost(secrets), LOGO_ORIGIN];
}

export function sources(ctx: PlanContext): string[] {
  if (ctx.force) return [SOURCE_KEY];
  const last = ctx.schedule.get(SOURCE_KEY)?.lastSuccessAt;
  const at = last ? Date.parse(last) : Number.NaN;
  if (!Number.isFinite(at)) return [SOURCE_KEY];
  return ctx.now().getTime() - at >= DUE_AFTER_MS ? [SOURCE_KEY] : [];
}

// ---------------------------------------------------------------------------------------------

interface Session {
  host: string;
  cookie: string;
}

interface Seen {
  card: OverviewCard;
  /** Category ids in navigation order. */
  categoryIds: number[];
}

/** Runs `fn` over `items` with at most `limit` in flight; the first rejection stops new work. */
async function pool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (rejected) throw rejected.reason;
}

function request(ctx: RunContext, session: Session, path: string, label: string): Promise<HttpResponse> {
  const req: HttpRequest = {
    url: `${session.host}${path}`,
    headers: { ...BASE_HEADERS, cookie: `CBG3FE=${session.cookie}` },
    timeoutMs: REQUEST_TIMEOUT_MS,
    archive: false,
    label,
  };
  return ctx.http.request(req);
}

/** GET an authenticated page; session loss and bot challenges abort the run. */
async function page(ctx: RunContext, session: Session, path: string, label: string): Promise<HttpResponse> {
  const res = await request(ctx, session, path, label);
  const verdict = classifyPage(res);
  if (verdict === 'session_lost') {
    throw new AdapterError('session_lost', `${label}: session lost (status ${res.status})`);
  }
  if (verdict === 'blocked') throw new AdapterError('blocked', `${label}: blocked (status ${res.status})`);
  if (verdict !== 'ok')
    throw new AdapterError(`${label}_failed`, `${label}: unexpected status ${res.status}`);
  return res;
}

async function login(ctx: RunContext, host: string): Promise<Session> {
  const email = ctx.secrets.BENEFITSATWORK_EMAIL ?? '';
  const password = ctx.secrets.BENEFITSATWORK_PASSWORD ?? '';
  if (!email || !password) {
    throw new AdapterError('config', 'BENEFITSATWORK_EMAIL and BENEFITSATWORK_PASSWORD are required');
  }
  const body = new URLSearchParams({
    'loginData[email]': email,
    'loginData[password]': password,
    'cbg3-submit': 'Inloggen',
  }).toString();
  const res = await ctx.http.request({
    url: `${host}/login`,
    method: 'POST',
    headers: {
      ...BASE_HEADERS,
      'content-type': 'application/x-www-form-urlencoded',
      origin: host,
      referer: `${host}/login`,
    },
    body,
    timeoutMs: REQUEST_TIMEOUT_MS,
    // A failed login must never be repeated automatically (account lockout).
    retry: false,
    archive: false,
    label: 'login',
  });
  if (res.challenge) throw new AdapterError('blocked', `login: blocked (status ${res.status})`);
  const result = parseLogin(res);
  if (!result.ok) throw new AdapterError('login_failed', result.message);
  return { host, cookie: result.cookie };
}

const DUTCH_LABEL = new Map(KNOWN_CATEGORIES.map((c) => [c.id, c.label]));

interface CategoryPlan {
  categories: NavCategory[];
  stats: Record<string, number>;
  notes: string[];
}

/** Navigation categories (Dutch labels for known ids), compared with the fallback list. */
export function planCategories(discovered: readonly NavCategory[]): CategoryPlan {
  const known = new Set(KNOWN_CATEGORIES.map((c) => c.id));
  if (discovered.length === 0) {
    return {
      categories: [...KNOWN_CATEGORIES],
      stats: { nav_categories: 0, nav_fallback: 1, nav_categories_added: 0, nav_categories_missing: 0 },
      notes: ['Categorieën konden niet uit het menu gelezen worden; de vaste lijst is gebruikt.'],
    };
  }
  const ids = new Set(discovered.map((c) => c.id));
  const added = discovered.filter((c) => !known.has(c.id)).length;
  const missing = KNOWN_CATEGORIES.filter((c) => !ids.has(c.id)).length;
  return {
    categories: discovered.map((c) => ({ id: c.id, label: DUTCH_LABEL.get(c.id) ?? c.label })),
    stats: {
      nav_categories: discovered.length,
      nav_fallback: 0,
      nav_categories_added: added,
      nav_categories_missing: missing,
    },
    notes: [],
  };
}

/** Tickets category → ticket; voucher wording (or the platform's voucher shop CTA) → voucher; else discount. */
export function offerTypeFor(categoryIds: readonly number[], voucher: boolean): OfferType {
  if (categoryIds.includes(TICKETS_CATEGORY_ID)) return 'ticket';
  return voucher ? 'voucher' : 'discount';
}

/** CTA into the platform's own e-voucher shop (vouchers-at-work.com). */
function isVoucherShop(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'vouchers-at-work.com' || host.endsWith('.vouchers-at-work.com');
  } catch {
    return false;
  }
}

const usableName = (name: string | null): string | null =>
  name && name.trim().toLowerCase() !== 'unknown' ? name : null;

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;

interface DetailOutcome {
  detail: Detail | null;
  /** Set when the fetch failed or did not return the requested offer. */
  error: string | null;
}

async function fetchDetail(ctx: RunContext, session: Session, seen: Seen): Promise<DetailOutcome> {
  let res: HttpResponse;
  try {
    res = await request(ctx, session, seen.card.path, 'detail');
  } catch (err) {
    if (
      err instanceof TransportError &&
      (err.kind === 'timeout' || err.kind === 'network' || err.kind === 'size')
    ) {
      return { detail: null, error: err.kind };
    }
    throw err;
  }
  const verdict = classifyPage(res);
  if (verdict === 'session_lost') {
    throw new AdapterError('session_lost', `detail: session lost (status ${res.status})`);
  }
  if (verdict === 'blocked') throw new AdapterError('blocked', `detail: blocked (status ${res.status})`);
  if (verdict !== 'ok') return { detail: null, error: `status_${res.status}` };
  const detail = parseDetail(res.body);
  if (detail.offerId !== seen.card.offerId) return { detail: null, error: 'other_offer' };
  return { detail, error: null };
}

export interface BuildInput {
  seen: Seen;
  labels: ReadonlyMap<number, string>;
  previous: PreviousOffer | undefined;
  state: OfferState | null;
  /** Fresh detail of this run, or null when reused / failed / not fetched. */
  detail: Detail | null;
  detailError: string | null;
  override: OverrideEntry | undefined;
  nowIso: string;
}

/** Normalised offer from the card, the (fresh or stored) detail observation and the curated override. */
export function buildOffer(input: BuildInput): ScrapedOffer {
  const { seen, previous, state, detail, override } = input;
  const card = seen.card;
  const fingerprint = fingerprintOf(card);
  const rawName = usableName(card.name) ?? usableName(detail?.name ?? null);
  const name = rawName ? clip(rawName, LIMITS.text.name) : null;
  const categories = seen.categoryIds
    .map((id) => input.labels.get(id))
    .filter((label): label is string => label !== undefined)
    .slice(0, LIMITS.categoriesPerOffer);

  let scrapedDomains: DomainCandidate[];
  let aiHints: string[];
  let benefit: string | null;
  let summary: string | null;
  let voucher: boolean;
  let carriedOver = false;
  let nextState: OfferState;
  if (detail) {
    const extraction = extractDomains(detail.ctaUrls, detail.linkUrls, name ?? '');
    scrapedDomains = extraction.domains;
    aiHints = extraction.aiHints;
    benefit = detail.benefit;
    summary = detail.summary;
    voucher =
      [detail.name, detail.claim, detail.saleOptions].some((t) => t !== null && VOUCHER_WORDING.test(t)) ||
      detail.ctaUrls.some(isVoucherShop);
    nextState = {
      fingerprint,
      detailFetchedAt: input.nowIso,
      detailVersion: DETAIL_VERSION,
      detailError: false,
      voucher,
      aiHints,
    };
  } else {
    // Reused (not due), deferred (budget) or failed: keep the last observation, never write [] over it.
    // The stored fingerprint is kept so a changed/new card stays due until a detail fetch succeeds.
    const failed = input.detailError !== null;
    scrapedDomains = previous ? [...previous.scrapedDomains] : [];
    aiHints = state?.aiHints ?? [];
    benefit = previous?.data.benefit ?? null;
    summary = previous?.data.summary ?? null;
    voucher = state?.voucher ?? false;
    carriedOver = failed && previous !== undefined;
    nextState = state
      ? { ...state, detailError: state.detailError || failed }
      : { fingerprint, detailFetchedAt: null, detailVersion: 0, detailError: failed, voucher, aiHints };
  }
  benefit = benefit ?? card.discount;
  summary = summary ?? card.copy;

  const merchantName = name ?? 'Unknown';
  const offer: ScrapedOffer = {
    localId: card.offerId,
    data: {
      merchant: { name: merchantName, logoUrl: card.logoUrl },
      title: clip(benefit ? `${merchantName}: ${benefit}` : merchantName, LIMITS.text.title),
      benefit: benefit ? clip(benefit, LIMITS.text.benefit) : null,
      summary: summary ? clip(summary, LIMITS.text.summary) : null,
      type: offerTypeFor(
        seen.categoryIds,
        voucher || [name, card.copy].some((t) => t !== null && VOUCHER_WORDING.test(t)),
      ),
      categories,
      link: { kind: 'tenant-path', path: card.path },
    },
    scrapedDomains,
    adapterState: { ...nextState },
  };
  if (aiHints.length > 0) offer.aiHints = aiHints;
  if (carriedOver) offer.carriedOver = true;
  if (!name) offer.quarantined = 'missing merchant name on the overview card';
  if (override) {
    offer.curated = {
      mode: 'replace',
      basis: 'manual',
      domains: override.domains.map((hostname) => {
        const candidate: DomainCandidate = { hostname, includeSubdomains: false };
        if (override.evidence[0]) candidate.evidenceUrl = override.evidence[0];
        return candidate;
      }),
    };
    offer.skipAi = true;
  }
  return offer;
}

// ---------------------------------------------------------------------------------------------

export const OVERRIDES: ReadonlyMap<string, OverrideEntry> = loadOverrides(overridesJson);

export interface AdapterOptions {
  overrides?: ReadonlyMap<string, OverrideEntry>;
}

export function createAdapter(options: AdapterOptions = {}): PlatformAdapter & {
  resolveOrigins(secrets: Record<string, string>): string[];
} {
  const overrides = options.overrides ?? OVERRIDES;
  return {
    id: PLATFORM_ID,
    version: '1.0.0',
    // The tenant origin comes from secrets; the runner adds it via resolveOrigins(). The logo CDN is the
    // only fixed origin (logos are referenced, not fetched, but kept allowlisted for previews).
    origins: [LOGO_ORIGIN],
    budgets: BUDGETS,
    guards: { maxCountDrop: 0.25, minCategoryForEmptyCheck: 5, maxDomainCoverageDropPp: 15 },
    secrets: [...SECRET_KEYS],
    resolveOrigins,
    sources,
    run: (ctx) => run(ctx, overrides),
  };
}

async function run(ctx: RunContext, overrides: ReadonlyMap<string, OverrideEntry>): Promise<AdapterResult> {
  const startedAt = ctx.now().toISOString();
  if (!ctx.dueSources.includes(SOURCE_KEY)) {
    return { offers: [], coverage: [{ sourceKey: SOURCE_KEY, status: 'skipped' }], stats: {}, partial: true };
  }
  const host = tenantHost(ctx.secrets);
  const session = await login(ctx, host);
  const notes: string[] = [];
  const stats: Record<string, number> = {};
  let degraded = false;

  // The portal UI language is an account setting (not Accept-Language). Switch to Dutch for the run and
  // put the owner's setting back afterwards.
  let home = await page(ctx, session, '/', 'home');
  const originalLanguage = pageLanguage(home.body);
  if (originalLanguage !== SOURCE_LANGUAGE)
    home = await page(ctx, session, `/?lang=${SOURCE_LANGUAGE}`, 'home');
  const language = pageLanguage(home.body);
  stats.language_switched = originalLanguage !== SOURCE_LANGUAGE ? 1 : 0;
  if (language !== SOURCE_LANGUAGE) {
    degraded = true;
    notes.push('De portaaltaal kon niet op Nederlands gezet worden; teksten kunnen in een andere taal zijn.');
    ctx.log.warn('benefitsatwork: page language is not Dutch', { language });
  }

  try {
    const plan = planCategories(parseNavigationCategories(home.body));
    Object.assign(stats, plan.stats);
    notes.push(...plan.notes);
    if (plan.stats.nav_fallback) degraded = true;
    if (plan.stats.nav_categories_added || plan.stats.nav_categories_missing) {
      ctx.log.warn('benefitsatwork: navigation categories differ from the known list', {
        discovered: plan.categories.map((c) => c.id),
        known: KNOWN_CATEGORIES.map((c) => c.id),
      });
    }
    const labels = new Map(plan.categories.map((c) => [c.id, c.label]));

    // Overviews
    const perCategory = new Map<number, OverviewCard[]>();
    await pool(plan.categories, BUDGETS.perOrigin.concurrency, async (category) => {
      if (ctx.signal.aborted) throw new AdapterError('aborted', 'run aborted');
      const res = await page(ctx, session, `/overview/${category.id}`, 'overview');
      const overview = parseOverview(res.body);
      if (overview.categoryId !== null && overview.categoryId !== category.id) {
        ctx.log.warn('benefitsatwork: overview reports another category id', {
          requested: category.id,
          declared: overview.categoryId,
        });
      }
      if (overview.cards.length === 0) {
        throw new AdapterError('empty_category', `category ${category.id} (${category.label}) has no offers`);
      }
      perCategory.set(category.id, overview.cards);
    });

    const seen = new Map<string, Seen>();
    const passCounts = [0, 0, 0];
    for (const category of plan.categories) {
      const cards = perCategory.get(category.id) ?? [];
      stats[`category:${category.label}`] = cards.length;
      for (const card of cards) {
        passCounts[card.pass - 1] = (passCounts[card.pass - 1] ?? 0) + 1;
        const existing = seen.get(card.offerId);
        if (!existing) {
          seen.set(card.offerId, { card: { ...card }, categoryIds: [category.id] });
          continue;
        }
        if (!existing.categoryIds.includes(category.id)) existing.categoryIds.push(category.id);
        // First occurrence wins; later ones only fill gaps (e.g. a banner seen before its full card).
        existing.card.name ??= card.name;
        existing.card.logoUrl ??= card.logoUrl;
        existing.card.discount ??= card.discount;
        existing.card.copy ??= card.copy;
      }
    }
    stats.cards_pass1 = passCounts[0] ?? 0;
    stats.cards_pass2 = passCounts[1] ?? 0;
    stats.cards_pass3 = passCounts[2] ?? 0;
    stats.offers = seen.size;

    // Details (incremental)
    const now = ctx.now();
    const nowIso = now.toISOString();
    const needs: { seen: Seen; reason: Exclude<DetailReason, null>; fetchedAt: string | null }[] = [];
    for (const item of seen.values()) {
      if (!usableName(item.card.name)) continue;
      const state = readState(ctx.previous.offers.get(item.card.offerId));
      const reason = detailReason(state, fingerprintOf(item.card), now);
      if (reason) needs.push({ seen: item, reason, fetchedAt: state?.detailFetchedAt ?? null });
    }
    needs.sort(compareDetailNeed);
    const room = Math.max(0, BUDGETS.maxRequests - ctx.http.usage.requests - RESERVED_REQUESTS);
    const planned = needs.slice(0, room);
    stats.details_due = needs.length;
    stats.details_deferred = needs.length - planned.length;
    stats.details_reused = seen.size - needs.length;

    const details = new Map<string, DetailOutcome>();
    let budgetHit = false;
    await pool(planned, BUDGETS.perOrigin.concurrency, async (need) => {
      if (ctx.signal.aborted) throw new AdapterError('aborted', 'run aborted');
      if (budgetHit) return;
      try {
        details.set(need.seen.card.offerId, await fetchDetail(ctx, session, need.seen));
      } catch (err) {
        if (err instanceof TransportError && err.kind === 'budget') {
          budgetHit = true;
          return;
        }
        throw err;
      }
    });
    const failed = [...details.values()].filter((d) => d.error !== null).length;
    stats.details_fetched = details.size - failed;
    stats.details_failed = failed;
    stats.details_deferred += planned.length - details.size;
    if (failed > 0)
      ctx.log.warn('benefitsatwork: detail fetches failed', { failed, attempted: details.size });
    if (failed > Math.max(5, details.size * 0.05)) {
      degraded = true;
      notes.push(`${failed} detailpagina's konden niet geladen worden; de vorige domeinen zijn behouden.`);
    }

    // Offers
    const offers: ScrapedOffer[] = [];
    let mismatches = 0;
    let applied = 0;
    for (const item of seen.values()) {
      const previous = ctx.previous.offers.get(item.card.offerId);
      const outcome = details.get(item.card.offerId);
      const override = overrides.get(item.card.offerId);
      const offer = buildOffer({
        seen: item,
        labels,
        previous,
        state: readState(previous),
        detail: outcome?.detail ?? null,
        detailError: outcome?.error ?? null,
        override,
        nowIso,
      });
      if (override) {
        applied++;
        if (!sameName(override.name, offer.data.merchant.name)) {
          mismatches++;
          ctx.log.warn('benefitsatwork: override name differs from scraped name', {
            offerId: item.card.offerId,
            override: override.name,
            scraped: offer.data.merchant.name,
          });
        }
      }
      offers.push(offer);
    }
    stats.overrides_applied = applied;
    stats.overrides_unseen = [...overrides.keys()].filter((id) => !seen.has(id)).length;
    stats.override_name_mismatch = mismatches;
    stats.quarantined = offers.filter((o) => o.quarantined).length;
    stats.carried_over = offers.filter((o) => o.carriedOver).length;
    stats.with_scraped_domains = offers.filter((o) => o.scrapedDomains.length > 0).length;

    const coverage: SourceCoverage = { sourceKey: SOURCE_KEY, status: degraded ? 'degraded' : 'ok' };
    if (degraded && notes.length > 0) coverage.note = clip(notes.join(' '), LIMITS.text.coverageGap);
    return { offers, coverage: [coverage], stats, sourceCheckedAt: startedAt };
  } finally {
    if (originalLanguage && originalLanguage !== SOURCE_LANGUAGE && !ctx.signal.aborted) {
      try {
        await request(ctx, session, `/?lang=${originalLanguage}`, 'language');
      } catch (err) {
        ctx.log.warn('benefitsatwork: could not restore the portal language', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    stats.requests = ctx.http.usage.requests;
  }
}

export const adapter = createAdapter();
export default adapter;
