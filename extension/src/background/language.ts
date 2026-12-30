import type { TranslationLanguage, UiLanguage } from '@benefits-scanner/schema';
import { resolveLanguage } from '../i18n/index.ts';
import type { Settings } from '../shared/messages.ts';

export function uiLanguage(settings: Settings, languages: readonly string[]): UiLanguage {
  return resolveLanguage(settings.uiLanguage, languages);
}

/** Language whose translation overlay is used for these settings, or null (show the Dutch source). */
export function overlayLanguage(
  settings: Settings,
  languages: readonly string[],
): TranslationLanguage | null {
  if (!settings.translateOffers) return null;
  const lang = uiLanguage(settings, languages);
  return lang === 'nl' ? null : lang;
}
