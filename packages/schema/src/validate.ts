import { isIntermediary, validHostname } from '@benefits-scanner/matching';
import { canonicalInstant, compareDates, isPlainDate, parseInstant } from './dates.ts';
import { LIMITS } from './limits.ts';
import {
  ADAPTERS,
  type Availability,
  CHANNELS,
  FEED_HEALTH,
  type FeedIndex,
  HEALTH,
  type IndexPlatform,
  type LinkPolicy,
  type Localized,
  MATCH_BASES,
  type MatchRule,
  OFFER_TYPES,
  type Offer,
  type OfferLink,
  type OfferSource,
  type OrderingWindow,
  PLATFORM_KINDS,
  type PlatformDescriptor,
  type PlatformFeed,
  type PlatformSetting,
  PRACTICAL_KINDS,
  PRACTICAL_VARIANTS,
  type Practical,
  RELATIONSHIPS,
  type Redemption,
  SOURCE_TYPES,
  TRANSLATION_LANGUAGES,
  type TranslatedOffer,
  type TranslationLanguage,
  type TranslationOverlay,
  type TranslationRef,
  UI_LANGUAGES,
} from './types.ts';
import { safeHttpsUrl, safeRelativePath, sameOrigin } from './urls.ts';

export class SchemaError extends TypeError {
  readonly path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'SchemaError';
    this.path = path;
  }
}

type Obj = Record<string, unknown>;

const fail = (path: string, message: string): never => {
  throw new SchemaError(path, message);
};

function obj(value: unknown, path: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected an object');
  return value as Obj;
}

function text(value: unknown, path: string, max: number): string {
  if (typeof value !== 'string') return fail(path, 'expected a string');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) fail(path, `expected 1..${max} characters`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters except \t \n \r
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed))
    fail(path, 'contains control characters');
  return trimmed;
}

function nullableText(value: unknown, path: string, max: number): string | null {
  return value === null || value === undefined ? null : text(value, path, max);
}

function choice<T extends string>(value: unknown, choices: readonly T[], path: string): T {
  if (typeof value !== 'string' || !(choices as readonly string[]).includes(value)) {
    fail(path, `expected one of ${choices.join(', ')}`);
  }
  return value as T;
}

function list<T>(value: unknown, path: string, max: number, item: (v: unknown, p: string) => T): T[] {
  if (!Array.isArray(value)) return fail(path, 'expected an array');
  if (value.length > max) fail(path, `at most ${max} items`);
  return value.map((entry, index) => item(entry, `${path}[${index}]`));
}

function optionalList<T>(
  value: unknown,
  path: string,
  max: number,
  item: (v: unknown, p: string) => T,
): T[] | undefined {
  return value === undefined || value === null ? undefined : list(value, path, max, item);
}

function int(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail(path, `expected an integer ${min}..${max}`);
  }
  return value as number;
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'expected a boolean');
  return value as boolean;
}

function instant(value: unknown, path: string): string {
  const ms = parseInstant(value);
  if (ms === null) return fail(path, 'expected an ISO 8601 instant with offset');
  return canonicalInstant(ms);
}

function nullableInstant(value: unknown, path: string): string | null {
  return value === null || value === undefined ? null : instant(value, path);
}

function nullableDate(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  if (!isPlainDate(value)) fail(path, 'expected YYYY-MM-DD');
  return value as string;
}

function sha256(value: unknown, path: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))
    fail(path, 'expected a lowercase sha256 hex');
  return value as string;
}

const PLATFORM_ID = /^[a-z][a-z0-9-]{1,40}$/;
const OFFER_ID = /^[a-z0-9][a-zA-Z0-9._:-]{2,159}$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const COUNTRY = /^[A-Z]{2}$/;

function platformId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !PLATFORM_ID.test(value)) fail(path, 'invalid platform id');
  return value as string;
}

function localized(value: unknown, path: string, max: number): Localized {
  const record = obj(value, path);
  const result = {} as Localized;
  for (const lang of UI_LANGUAGES) result[lang] = text(record[lang], `${path}.${lang}`, max);
  return result;
}

// ---------------------------------------------------------------------------------------------
// Platform descriptor (bundled)

function setting(value: unknown, path: string): PlatformSetting {
  const record = obj(value, path);
  const pattern = text(record.pattern, `${path}.pattern`, 200);
  try {
    new RegExp(pattern);
  } catch {
    fail(`${path}.pattern`, 'invalid regular expression');
  }
  if (!pattern.startsWith('^') || !pattern.endsWith('$')) fail(`${path}.pattern`, 'must be anchored');
  const key = text(record.key, `${path}.key`, 40);
  if (!/^[a-z][a-zA-Z0-9]*$/.test(key)) fail(`${path}.key`, 'invalid key');
  return {
    key,
    type: choice(record.type, ['subdomain'] as const, `${path}.type`),
    required: bool(record.required, `${path}.required`),
    pattern,
    maxLength: int(record.maxLength, `${path}.maxLength`, 1, 253),
    label: localized(record.label, `${path}.label`, LIMITS.text.label),
    help: localized(record.help, `${path}.help`, LIMITS.text.help),
  };
}

function linkPolicy(value: unknown, path: string): LinkPolicy {
  const record = obj(value, path);
  const kind = choice(record.kind, ['tenant-path', 'absolute'] as const, `${path}.kind`);
  if (kind === 'tenant-path') {
    const hostTemplate = text(record.hostTemplate, `${path}.hostTemplate`, 200);
    if (!/^\{tenant\}(?:\.[a-z0-9-]+)+$/.test(hostTemplate))
      fail(`${path}.hostTemplate`, 'invalid host template');
    return { kind, hostTemplate };
  }
  const allowedOrigins = list(record.allowedOrigins, `${path}.allowedOrigins`, 20, (entry, p) => {
    const url = safeHttpsUrl(entry);
    if (!url || new URL(url).origin !== entry) fail(p, 'expected a bare https origin');
    return entry as string;
  });
  return { kind, allowedOrigins };
}

export function validateDescriptor(input: unknown): PlatformDescriptor {
  const record = obj(input, 'platform');
  const adapter = choice(record.adapter, ADAPTERS, 'platform.adapter');
  const link = linkPolicy(record.link, 'platform.link');
  if ((adapter === 'tenant-path@1') !== (link.kind === 'tenant-path')) {
    fail('platform.link.kind', 'does not match adapter');
  }
  const settings = list(record.settings ?? [], 'platform.settings', 10, setting);
  if (link.kind === 'tenant-path' && !settings.some((s) => s.key === 'tenant' && s.required)) {
    fail('platform.settings', 'tenant-path platforms need a required "tenant" setting');
  }
  const accentColor = text(record.accentColor, 'platform.accentColor', 7);
  if (!/^#[0-9a-f]{6}$/i.test(accentColor)) fail('platform.accentColor', 'expected #rrggbb');
  const logo = record.logo === undefined ? undefined : text(record.logo, 'platform.logo', 100);
  if (logo !== undefined && !/^[a-z0-9-]+\.(?:svg|png)$/.test(logo))
    fail('platform.logo', 'invalid logo file');
  const result: PlatformDescriptor = {
    id: platformId(record.id, 'platform.id'),
    adapter,
    kind: choice(record.kind, PLATFORM_KINDS, 'platform.kind'),
    countries: list(record.countries, 'platform.countries', 50, (v, p) => {
      if (typeof v !== 'string' || !COUNTRY.test(v)) fail(p, 'expected a country code');
      return v as string;
    }),
    name: localized(record.name, 'platform.name', LIMITS.text.name),
    description: localized(record.description, 'platform.description', LIMITS.text.description),
    accentColor,
    settings,
    link,
    sourceLanguage: choice(record.sourceLanguage, ['nl'] as const, 'platform.sourceLanguage'),
  };
  if (logo !== undefined) result.logo = logo;
  return result;
}

// ---------------------------------------------------------------------------------------------
// Index

function translationRef(value: unknown, path: string): TranslationRef {
  const record = obj(value, path);
  const p = safeRelativePath(record.path);
  if (!p?.startsWith('/v2/translations/') || !p.endsWith('.json')) fail(`${path}.path`, 'invalid path');
  return {
    path: p as string,
    sha256: sha256(record.sha256, `${path}.sha256`),
    bytes: int(record.bytes, `${path}.bytes`, 1, LIMITS.overlayBytes),
  };
}

function indexPlatform(value: unknown, path: string): IndexPlatform {
  const record = obj(value, path);
  const id = platformId(record.id, `${path}.id`);
  const feed = safeRelativePath(record.feed);
  if (feed !== `/v2/platforms/${id}.json`) fail(`${path}.feed`, 'must be /v2/platforms/<id>.json');
  const translationsInput = obj(record.translations ?? {}, `${path}.translations`);
  const translations: Partial<Record<TranslationLanguage, TranslationRef>> = {};
  for (const lang of TRANSLATION_LANGUAGES) {
    if (translationsInput[lang] !== undefined) {
      const ref = translationRef(translationsInput[lang], `${path}.translations.${lang}`);
      if (ref.path !== `/v2/translations/${id}.${lang}.json`)
        fail(`${path}.translations.${lang}.path`, 'mismatch');
      translations[lang] = ref;
    }
  }
  const minExtensionVersion = text(record.minExtensionVersion, `${path}.minExtensionVersion`, 20);
  if (!VERSION.test(minExtensionVersion)) fail(`${path}.minExtensionVersion`, 'expected x.y.z');
  if (record.feedSchemaVersion !== 2) fail(`${path}.feedSchemaVersion`, 'unsupported');
  return {
    id,
    // Unknown adapters are tolerated here and filtered by the client (newer backend, older extension).
    adapter: text(record.adapter, `${path}.adapter`, 40) as IndexPlatform['adapter'],
    feed: feed as string,
    feedSchemaVersion: 2,
    sha256: sha256(record.sha256, `${path}.sha256`),
    bytes: int(record.bytes, `${path}.bytes`, 1, LIMITS.feedBytes),
    offerCount: int(record.offerCount, `${path}.offerCount`, 0, LIMITS.offersPerFeed),
    updatedAt: instant(record.updatedAt, `${path}.updatedAt`),
    sourceCheckedAt: nullableInstant(record.sourceCheckedAt, `${path}.sourceCheckedAt`),
    health: choice(record.health, HEALTH, `${path}.health`),
    translations,
    minExtensionVersion,
  };
}

export function validateIndex(input: unknown): FeedIndex {
  const record = obj(input, 'index');
  if (record.schemaVersion !== 2) fail('index.schemaVersion', 'unsupported version');
  const platforms = list(record.platforms, 'index.platforms', LIMITS.platformsPerIndex, indexPlatform);
  const ids = new Set<string>();
  for (const p of platforms) {
    if (ids.has(p.id)) fail('index.platforms', `duplicate platform ${p.id}`);
    ids.add(p.id);
  }
  return { schemaVersion: 2, generatedAt: instant(record.generatedAt, 'index.generatedAt'), platforms };
}

// ---------------------------------------------------------------------------------------------
// Feed

function matchRule(value: unknown, path: string): MatchRule {
  const record = obj(value, path);
  const hostname = record.hostname;
  if (!validHostname(hostname)) return fail(`${path}.hostname`, 'invalid hostname');
  const relationship = choice(record.relationship, RELATIONSHIPS, `${path}.relationship`);
  return {
    hostname,
    includeSubdomains: bool(record.includeSubdomains, `${path}.includeSubdomains`),
    relationship,
    basis: choice(record.basis, MATCH_BASES, `${path}.basis`),
  };
}

function offerLink(value: unknown, path: string, policy: LinkPolicy | undefined): OfferLink {
  const record = obj(value, path);
  const kind = choice(record.kind, ['absolute', 'tenant-path'] as const, `${path}.kind`);
  if (policy && policy.kind !== kind) fail(`${path}.kind`, 'does not match the platform link policy');
  if (kind === 'tenant-path') {
    const p = safeRelativePath(record.path);
    if (!p) fail(`${path}.path`, 'invalid relative path');
    return { kind, path: p as string };
  }
  const url = safeHttpsUrl(record.url, policy?.kind === 'absolute' ? policy.allowedOrigins : undefined);
  if (!url) fail(`${path}.url`, 'URL not allowed by the platform link policy');
  return { kind, url: url as string };
}

const textList = (max: number, itemMax: number) => (v: unknown, p: string) =>
  list(v, p, max, (e, q) => text(e, q, itemMax));

function redemption(value: unknown, path: string): Redemption {
  const record = obj(value, path);
  return {
    channels: list(record.channels, `${path}.channels`, 4, (v, p) => choice(v, CHANNELS, p)),
    countries: list(record.countries ?? [], `${path}.countries`, 50, (v, p) => {
      if (typeof v !== 'string' || !COUNTRY.test(v)) fail(p, 'expected a country code');
      return v as string;
    }),
    steps: textList(LIMITS.listItems, LIMITS.text.listItem)(record.steps ?? [], `${path}.steps`),
    restrictions: textList(LIMITS.listItems, LIMITS.text.listItem)(
      record.restrictions ?? [],
      `${path}.restrictions`,
    ),
    expiresOn: nullableDate(record.expiresOn, `${path}.expiresOn`),
  };
}

function ordering(value: unknown, path: string): OrderingWindow {
  const record = obj(value, path);
  const startDate = nullableDate(record.startDate, `${path}.startDate`);
  const endDate = nullableDate(record.endDate, `${path}.endDate`);
  if (startDate && endDate && compareDates(startDate, endDate) > 0) fail(path, 'start after end');
  return {
    startDate,
    endDate,
    timeZone: choice(record.timeZone, ['Europe/Brussels'] as const, `${path}.timeZone`),
  };
}

function availability(value: unknown, path: string): Availability {
  const record = obj(value, path);
  const verification = choice(
    record.verification,
    ['verified', 'unconfirmed'] as const,
    `${path}.verification`,
  );
  const checkedAt = nullableInstant(record.checkedAt, `${path}.checkedAt`);
  if (verification === 'verified' && !checkedAt) fail(`${path}.checkedAt`, 'verified requires checkedAt');
  return {
    ordering: choice(record.ordering, ['open', 'closed', 'unknown'] as const, `${path}.ordering`),
    stock: choice(record.stock, ['in_stock', 'sold_out', 'unknown'] as const, `${path}.stock`),
    verification,
    checkedAt,
    reason: text(record.reason, `${path}.reason`, LIMITS.text.reason),
  };
}

function practical(value: unknown, path: string): Practical {
  const record = obj(value, path);
  const result: Practical = {
    kind: choice(record.kind, PRACTICAL_KINDS, `${path}.kind`),
    text: text(record.text, `${path}.text`, LIMITS.text.practical),
  };
  if (record.variant != null) result.variant = choice(record.variant, PRACTICAL_VARIANTS, `${path}.variant`);
  return result;
}

function source(value: unknown, path: string): OfferSource {
  const record = obj(value, path);
  const url = safeHttpsUrl(record.url);
  if (!url) fail(`${path}.url`, 'expected an https URL');
  const result: OfferSource = {
    type: choice(record.type, SOURCE_TYPES, `${path}.type`),
    url: url as string,
    checkedAt: instant(record.checkedAt, `${path}.checkedAt`),
  };
  if (record.edition !== undefined && record.edition !== null) {
    result.edition = text(record.edition, `${path}.edition`, 200);
  }
  if (record.page !== undefined && record.page !== null)
    result.page = int(record.page, `${path}.page`, 1, 10000);
  return result;
}

export interface OfferContext {
  platformId?: string;
  link?: LinkPolicy;
}

export function validateOffer(input: unknown, path = 'offer', context: OfferContext = {}): Offer {
  const record = obj(input, path);
  const id = text(record.id, `${path}.id`, LIMITS.text.id);
  if (!OFFER_ID.test(id)) fail(`${path}.id`, 'invalid offer id');
  if (context.platformId && !id.startsWith(`${context.platformId}:`))
    fail(`${path}.id`, 'must start with "<platformId>:"');
  const merchant = obj(record.merchant, `${path}.merchant`);
  const logoUrl = merchant.logoUrl == null ? null : safeHttpsUrl(merchant.logoUrl);
  if (merchant.logoUrl != null && !logoUrl) fail(`${path}.merchant.logoUrl`, 'expected an https URL');
  const contentHash = sha256(record.contentHash, `${path}.contentHash`);
  // An intermediary never counts as the merchant. Such a rule is dropped instead of rejecting the feed:
  // the intermediary list differs between backend and extension versions, and one stale rule must not
  // invalidate a whole platform.
  const rules = list(record.matching ?? [], `${path}.matching`, LIMITS.rulesPerOffer, matchRule).filter(
    (rule) => rule.relationship === 'direct_platform_benefit' || !isIntermediary(rule.hostname),
  );
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.hostname)) fail(`${path}.matching`, `duplicate hostname ${rule.hostname}`);
    seen.add(rule.hostname);
  }
  const result: Offer = {
    id,
    merchant: { name: text(merchant.name, `${path}.merchant.name`, LIMITS.text.name), logoUrl },
    title: text(record.title, `${path}.title`, LIMITS.text.title),
    benefit: nullableText(record.benefit, `${path}.benefit`, LIMITS.text.benefit),
    summary: nullableText(record.summary, `${path}.summary`, LIMITS.text.summary),
    type: choice(record.type, OFFER_TYPES, `${path}.type`),
    categories: textList(LIMITS.categoriesPerOffer, LIMITS.text.category)(
      record.categories ?? [],
      `${path}.categories`,
    ),
    link: offerLink(record.link, `${path}.link`, context.link),
    matching: rules,
    firstSeenAt: instant(record.firstSeenAt, `${path}.firstSeenAt`),
    contentHash,
  };
  if (record.redemption != null) result.redemption = redemption(record.redemption, `${path}.redemption`);
  if (record.ordering != null) result.ordering = ordering(record.ordering, `${path}.ordering`);
  if (record.availability != null)
    result.availability = availability(record.availability, `${path}.availability`);
  const eligibility = optionalList(record.eligibility, `${path}.eligibility`, 30, (v, p) =>
    text(v, p, LIMITS.text.listItem),
  );
  if (eligibility) result.eligibility = eligibility;
  const practicalList = optionalList(record.practical, `${path}.practical`, 10, practical);
  if (practicalList) result.practical = practicalList;
  const sources = optionalList(record.sources, `${path}.sources`, 30, source);
  if (sources) result.sources = sources;
  return result;
}

export function validateFeed(input: unknown, link?: LinkPolicy): PlatformFeed {
  const record = obj(input, 'feed');
  if (record.schemaVersion !== 2) fail('feed.schemaVersion', 'unsupported version');
  const id = platformId(record.platformId, 'feed.platformId');
  const health = obj(record.health, 'feed.health');
  const generatedAt = instant(record.generatedAt, 'feed.generatedAt');
  const generatedMs = parseInstant(generatedAt) as number;
  const context: OfferContext = link ? { platformId: id, link } : { platformId: id };
  const offers = list(record.offers, 'feed.offers', LIMITS.offersPerFeed, (v, p) =>
    validateOffer(v, p, context),
  );
  const ids = new Set<string>();
  for (const offer of offers) {
    if (ids.has(offer.id)) fail('feed.offers', `duplicate offer id ${offer.id}`);
    ids.add(offer.id);
    const observed = [offer.availability?.checkedAt, ...(offer.sources ?? []).map((s) => s.checkedAt)];
    for (const at of observed) {
      if (at && (parseInstant(at) as number) > generatedMs)
        fail('feed.generatedAt', `predates an observation of ${offer.id}`);
    }
  }
  const sourceCheckedAt = nullableInstant(health.sourceCheckedAt, 'feed.health.sourceCheckedAt');
  if (sourceCheckedAt && (parseInstant(sourceCheckedAt) as number) > generatedMs) {
    fail('feed.generatedAt', 'predates health.sourceCheckedAt');
  }
  const status = choice(health.status, FEED_HEALTH, 'feed.health.status');
  if (status === 'empty' && offers.length > 0) fail('feed.health.status', '"empty" with offers');
  const snapshotId = text(record.snapshotId, 'feed.snapshotId', LIMITS.text.id);
  if (!snapshotId.startsWith(`${id}-`)) fail('feed.snapshotId', 'must start with "<platformId>-"');
  return {
    schemaVersion: 2,
    platformId: id,
    snapshotId,
    generatedAt,
    language: choice(record.language, ['nl'] as const, 'feed.language'),
    health: {
      status,
      sourceCheckedAt,
      coverageGaps: textList(50, LIMITS.text.coverageGap)(
        health.coverageGaps ?? [],
        'feed.health.coverageGaps',
      ),
    },
    offers,
  };
}

// ---------------------------------------------------------------------------------------------
// Translation overlay

function translatedOffer(value: unknown, path: string): TranslatedOffer {
  const record = obj(value, path);
  const result: TranslatedOffer = { contentHash: sha256(record.contentHash, `${path}.contentHash`) };
  const single = [
    ['title', LIMITS.text.title],
    ['benefit', LIMITS.text.benefit],
    ['summary', LIMITS.text.summary],
  ] as const;
  for (const [key, max] of single) {
    if (record[key] != null) result[key] = text(record[key], `${path}.${key}`, max);
  }
  for (const key of ['restrictions', 'steps', 'eligibility', 'practical'] as const) {
    if (record[key] != null)
      result[key] = textList(LIMITS.listItems, LIMITS.text.practical)(record[key], `${path}.${key}`);
  }
  return result;
}

export function validateOverlay(input: unknown): TranslationOverlay {
  const record = obj(input, 'overlay');
  if (record.schemaVersion !== 1) fail('overlay.schemaVersion', 'unsupported version');
  if (record.machineTranslated !== true) fail('overlay.machineTranslated', 'must be true');
  const offersInput = obj(record.offers, 'overlay.offers');
  const keys = Object.keys(offersInput);
  if (keys.length > LIMITS.offersPerFeed) fail('overlay.offers', 'too many offers');
  const offers: Record<string, TranslatedOffer> = Object.create(null);
  for (const key of keys) {
    if (!OFFER_ID.test(key)) fail('overlay.offers', `invalid offer id ${key}`);
    offers[key] = translatedOffer(offersInput[key], `overlay.offers.${key}`);
  }
  return {
    schemaVersion: 1,
    platformId: platformId(record.platformId, 'overlay.platformId'),
    language: choice(record.language, TRANSLATION_LANGUAGES, 'overlay.language'),
    sourceSnapshotId: text(record.sourceSnapshotId, 'overlay.sourceSnapshotId', LIMITS.text.id),
    generatedAt: instant(record.generatedAt, 'overlay.generatedAt'),
    machineTranslated: true,
    model: text(record.model, 'overlay.model', LIMITS.text.model),
    offers,
  };
}

// ---------------------------------------------------------------------------------------------
// Body parsing with byte caps

const encoder = new TextEncoder();

export function byteLength(body: string): number {
  return encoder.encode(body).byteLength;
}

function parseJson(body: unknown, maxBytes: number, what: string): unknown {
  if (typeof body !== 'string') return fail(what, 'expected text');
  if (body.length > maxBytes || byteLength(body) > maxBytes) fail(what, `exceeds ${maxBytes} bytes`);
  try {
    return JSON.parse(body);
  } catch {
    return fail(what, 'invalid JSON');
  }
}

export const parseIndex = (body: unknown): FeedIndex =>
  validateIndex(parseJson(body, LIMITS.indexBytes, 'index'));
export const parseFeed = (body: unknown, link?: LinkPolicy): PlatformFeed =>
  validateFeed(parseJson(body, LIMITS.feedBytes, 'feed'), link);
export const parseOverlay = (body: unknown): TranslationOverlay =>
  validateOverlay(parseJson(body, LIMITS.overlayBytes, 'overlay'));

export { sameOrigin };
