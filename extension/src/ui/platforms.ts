import { type PlatformDescriptor, type UiLanguage, validateDescriptor } from '@benefits-scanner/schema';
import { PLATFORM_DESCRIPTORS } from '../../../platforms/index.ts';

let cached: readonly PlatformDescriptor[] | null = null;

/** Validated bundled platform descriptors, in display order. Invalid entries are skipped. */
export function bundledPlatforms(
  raw: readonly unknown[] = PLATFORM_DESCRIPTORS,
): readonly PlatformDescriptor[] {
  if (raw === PLATFORM_DESCRIPTORS && cached) return cached;
  const out: PlatformDescriptor[] = [];
  for (const entry of raw) {
    try {
      out.push(validateDescriptor(entry));
    } catch {
      // A broken bundled descriptor is a build bug; never let it break the UI.
    }
  }
  if (raw === PLATFORM_DESCRIPTORS) cached = Object.freeze(out);
  return out;
}

export function platformName(platforms: readonly PlatformDescriptor[], id: string, lang: UiLanguage): string {
  return platforms.find((p) => p.id === id)?.name[lang] ?? id;
}

export function platformAccent(platforms: readonly PlatformDescriptor[], id: string): string | undefined {
  return platforms.find((p) => p.id === id)?.accentColor;
}

/** Validate a setting value against its descriptor rule. Returns an i18n error key or null. */
export function settingError(
  setting: PlatformDescriptor['settings'][number],
  value: string,
): 'settings.field.required' | 'settings.field.tooLong' | 'settings.field.invalidSubdomain' | null {
  if (value === '') return setting.required ? 'settings.field.required' : null;
  if (value.length > setting.maxLength) return 'settings.field.tooLong';
  let pattern: RegExp;
  try {
    pattern = new RegExp(setting.pattern);
  } catch {
    return 'settings.field.invalidSubdomain';
  }
  return pattern.test(value) ? null : 'settings.field.invalidSubdomain';
}
