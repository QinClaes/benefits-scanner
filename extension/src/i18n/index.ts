import { UI_LANGUAGES, type UiLanguage } from '@benefits-scanner/schema';
import type { UiLanguageSetting } from '../shared/messages.ts';
import de from './messages/de.json' with { type: 'json' };
import en from './messages/en.json' with { type: 'json' };
import fr from './messages/fr.json' with { type: 'json' };
import nl from './messages/nl.json' with { type: 'json' };

export {
  formatDate,
  formatDateTime,
  formatNumber,
  formatRelativeTime,
  LOCALES,
  type Messages,
  type Params,
  TIME_ZONE,
  t,
  tp,
} from './format.ts';

/** Raw catalogue shape: flat keys; plural entries are `{ one, other, … }` objects; `$`-keys are metadata. */
export type Catalogue = Readonly<Record<string, string | Readonly<Record<string, string>> | unknown>>;

export const CATALOGUES: Readonly<Record<UiLanguage, Catalogue>> = Object.freeze({ nl, fr, en, de });

export const FALLBACK_LANGUAGE: UiLanguage = 'en';

function isUiLanguage(value: string): value is UiLanguage {
  return (UI_LANGUAGES as readonly string[]).includes(value);
}

/** Explicit setting wins; otherwise the first browser language whose primary subtag we support; else `en`. */
export function resolveLanguage(
  setting: UiLanguageSetting,
  navigatorLanguages: readonly string[],
): UiLanguage {
  if (setting !== 'auto' && isUiLanguage(setting)) return setting;
  for (const tag of navigatorLanguages) {
    const primary = String(tag).split(/[-_]/)[0]?.toLowerCase() ?? '';
    if (isUiLanguage(primary)) return primary;
  }
  return FALLBACK_LANGUAGE;
}

/** Flatten a catalogue: plural objects become `key.one` / `key.other` …; metadata keys are dropped. */
export function flattenCatalogue(catalogue: Catalogue): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(catalogue)) {
    if (key.startsWith('$')) continue;
    if (typeof value === 'string') {
      out[key] = value;
    } else if (value && typeof value === 'object') {
      for (const [form, text] of Object.entries(value as Record<string, unknown>)) {
        if (typeof text === 'string') out[`${key}.${form}`] = text;
      }
    }
  }
  return out;
}

const cache = new Map<UiLanguage, Readonly<Record<string, string>>>();

/** Flat messages for a language (frozen, cached). Missing keys fall back to English. */
export function getMessages(lang: UiLanguage): Readonly<Record<string, string>> {
  let messages = cache.get(lang);
  if (!messages) {
    const base = flattenCatalogue(CATALOGUES[FALLBACK_LANGUAGE]);
    messages = Object.freeze(
      lang === FALLBACK_LANGUAGE ? base : { ...base, ...flattenCatalogue(CATALOGUES[lang]) },
    );
    cache.set(lang, messages);
  }
  return messages;
}

/** Key prefixes the injected toast needs; keeps the executeScript payload small. */
export const TOAST_MESSAGE_PREFIXES: readonly string[] = Object.freeze([
  'toast.',
  'availability.',
  'offer.',
  'count.',
  'common.',
]);

/** Subset of `getMessages(lang)` for `ToastPayload.messages`. */
export function getToastMessages(lang: UiLanguage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(getMessages(lang))) {
    if (TOAST_MESSAGE_PREFIXES.some((prefix) => key.startsWith(prefix))) out[key] = value;
  }
  return out;
}
