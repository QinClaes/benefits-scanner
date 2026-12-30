import benefitsatwork from './benefitsatwork/platform.json' with { type: 'json' };
import cera from './cera/platform.json' with { type: 'json' };
import eneco from './eneco/platform.json' with { type: 'json' };
import engie from './engie/platform.json' with { type: 'json' };
import luminus from './luminus/platform.json' with { type: 'json' };

/** Raw bundled descriptors (validate with `validateDescriptor` before use). Order = display order. */
export const PLATFORM_DESCRIPTORS: readonly unknown[] = Object.freeze([
  benefitsatwork,
  cera,
  eneco,
  engie,
  luminus,
]);
