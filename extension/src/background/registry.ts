/**
 * Platform registry: bundled descriptors (display metadata, link policy) merged with the remote index
 * (dynamic data). Index entries for unknown platforms, unsupported adapters or newer extension versions
 * are ignored.
 */
import {
  compareVersions,
  type FeedIndex,
  type IndexPlatform,
  type PlatformDescriptor,
  validateDescriptor,
} from '@benefits-scanner/schema';
import { PLATFORM_DESCRIPTORS } from '../../../platforms/index.ts';
import { isSupportedAdapter } from '../platforms/index.ts';

export interface RegistryEntry {
  descriptor: PlatformDescriptor;
  /** Index data, or null when the platform isn't published (yet) or is unusable for this build. */
  index: IndexPlatform | null;
}

export type IgnoredReason =
  'unknown_platform' | 'unsupported_adapter' | 'adapter_mismatch' | 'needs_newer_extension';

export interface Registry {
  entries: ReadonlyMap<string, RegistryEntry>;
  ignored: ReadonlyArray<{ id: string; reason: IgnoredReason }>;
}

let bundledCache: readonly PlatformDescriptor[] | null = null;

/** Validated bundled descriptors in display order (a broken descriptor is a build bug and throws). */
export function bundledDescriptors(
  raw: readonly unknown[] = PLATFORM_DESCRIPTORS,
): readonly PlatformDescriptor[] {
  if (raw === PLATFORM_DESCRIPTORS && bundledCache) return bundledCache;
  const out = raw.map((entry) => validateDescriptor(entry)).filter((d) => isSupportedAdapter(d.adapter));
  const frozen = Object.freeze(out);
  if (raw === PLATFORM_DESCRIPTORS) bundledCache = frozen;
  return frozen;
}

export function bundledIds(descriptors = bundledDescriptors()): string[] {
  return descriptors.map((d) => d.id);
}

export function descriptorFor(id: string, descriptors = bundledDescriptors()): PlatformDescriptor | null {
  return descriptors.find((d) => d.id === id) ?? null;
}

export function usableIndexEntry(
  descriptor: PlatformDescriptor,
  entry: IndexPlatform,
  version: string,
): IgnoredReason | null {
  if (!isSupportedAdapter(entry.adapter)) return 'unsupported_adapter';
  if (entry.adapter !== descriptor.adapter) return 'adapter_mismatch';
  if (compareVersions(entry.minExtensionVersion, version) > 0) return 'needs_newer_extension';
  return null;
}

export function buildRegistry(
  index: FeedIndex | null,
  version: string,
  descriptors = bundledDescriptors(),
): Registry {
  const entries = new Map<string, RegistryEntry>();
  for (const descriptor of descriptors) entries.set(descriptor.id, { descriptor, index: null });
  const ignored: Array<{ id: string; reason: IgnoredReason }> = [];
  for (const platform of index?.platforms ?? []) {
    const entry = entries.get(platform.id);
    if (!entry) {
      ignored.push({ id: platform.id, reason: 'unknown_platform' });
      continue;
    }
    const reason = usableIndexEntry(entry.descriptor, platform, version);
    if (reason) ignored.push({ id: platform.id, reason });
    else entry.index = platform;
  }
  return { entries, ignored };
}
