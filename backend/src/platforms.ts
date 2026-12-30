/** Validated bundled platform descriptors (platforms/<id>/platform.json). */
import { type PlatformDescriptor, validateDescriptor } from '@benefits-scanner/schema';
import { PLATFORM_DESCRIPTORS } from '../../platforms/index.ts';

let cached: PlatformDescriptor[] | null = null;

export function loadDescriptors(): PlatformDescriptor[] {
  cached ??= PLATFORM_DESCRIPTORS.map((raw) => validateDescriptor(raw));
  return cached;
}

export function descriptorFor(
  platformId: string,
  descriptors: readonly PlatformDescriptor[] = loadDescriptors(),
): PlatformDescriptor | null {
  return descriptors.find((descriptor) => descriptor.id === platformId) ?? null;
}
