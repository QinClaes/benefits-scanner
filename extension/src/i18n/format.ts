/**
 * Catalogue-free i18n helpers. Safe to bundle into the injected toast (no catalogues imported here).
 */
import type { UiLanguage } from '@benefits-scanner/schema';

export type Messages = Readonly<Record<string, string>>;
export type Params = Readonly<Record<string, string | number>>;

export const TIME_ZONE = 'Europe/Brussels';

/** BCP 47 locale used for Intl formatting per UI language (Belgian conventions where they exist). */
export const LOCALES: Readonly<Record<UiLanguage, string>> = Object.freeze({
  nl: 'nl-BE',
  fr: 'fr-BE',
  en: 'en-GB',
  de: 'de-BE',
});

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g;

function fill(template: string, params: Params | undefined): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  );
}

/** Translate `key`; unknown keys return the key itself (visible in development, never empty). */
export function t(messages: Messages, key: string, params?: Params): string {
  const template = Object.hasOwn(messages, key) ? messages[key] : undefined;
  return fill(template ?? key, params);
}

const pluralRules = new Map<UiLanguage, Intl.PluralRules>();

function pluralCategory(lang: UiLanguage, count: number): Intl.LDMLPluralRule {
  let rules = pluralRules.get(lang);
  if (!rules) {
    rules = new Intl.PluralRules(LOCALES[lang]);
    pluralRules.set(lang, rules);
  }
  return rules.select(count);
}

/**
 * Plural-aware translation. Looks up `key.<category>` (Intl.PluralRules), falling back to `key.other`.
 * `{count}` is filled with the locale-formatted number unless `params.count` is given.
 */
export function tp(
  messages: Messages,
  lang: UiLanguage,
  key: string,
  count: number,
  params?: Params,
): string {
  const category = pluralCategory(lang, count);
  const specific = `${key}.${category}`;
  const chosen = Object.hasOwn(messages, specific) ? specific : `${key}.other`;
  return t(messages, chosen, { count: formatNumber(lang, count), ...params });
}

export function formatNumber(lang: UiLanguage, value: number): string {
  return new Intl.NumberFormat(LOCALES[lang]).format(value);
}

const PLAIN_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Format a calendar date (`YYYY-MM-DD`, Europe/Brussels) or an RFC 3339 instant as a date. */
export function formatDate(lang: UiLanguage, value: string): string {
  const plain = PLAIN_DATE.exec(value);
  // Noon UTC falls on the same calendar day in Brussels all year round.
  const ms = plain
    ? Date.UTC(Number(plain[1]), Number(plain[2]) - 1, Number(plain[3]), 12)
    : Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  return new Intl.DateTimeFormat(LOCALES[lang], { dateStyle: 'medium', timeZone: TIME_ZONE }).format(ms);
}

/** Format an RFC 3339 instant as date + time in Europe/Brussels. */
export function formatDateTime(lang: UiLanguage, value: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  return new Intl.DateTimeFormat(LOCALES[lang], {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: TIME_ZONE,
  }).format(ms);
}

/** "5 minutes ago" style relative time for an instant (falls back to a date after a week). */
export function formatRelativeTime(lang: UiLanguage, value: string, now: number = Date.now()): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  const seconds = Math.round((ms - now) / 1000);
  const abs = Math.abs(seconds);
  const rtf = new Intl.RelativeTimeFormat(LOCALES[lang], { numeric: 'auto' });
  if (abs < 60) return rtf.format(0, 'second');
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
  if (abs < 86_400) return rtf.format(Math.round(seconds / 3600), 'hour');
  if (abs < 7 * 86_400) return rtf.format(Math.round(seconds / 86_400), 'day');
  return formatDate(lang, value);
}
