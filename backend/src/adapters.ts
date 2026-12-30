/**
 * Platform id → adapter module. Each adapter is imported lazily so a broken or missing adapter only
 * affects its own platform. Platforms without an entry (eneco, engie, luminus) are published as empty feeds.
 */
import type { PlatformAdapter } from './contract.ts';

type AdapterModule = { adapter?: PlatformAdapter };

const moduleUrl = (platformId: string): string =>
  new URL(`../../platforms/${platformId}/ingest/index.ts`, import.meta.url).href;

/** Platforms with an adapter (`platforms/<id>/ingest/index.ts` exporting `adapter`). */
export const ADAPTER_IDS: ReadonlySet<string> = new Set(['benefitsatwork', 'cera']);

export class AdapterLoadError extends Error {
  readonly platformId: string;
  constructor(platformId: string, message: string) {
    super(message);
    this.name = 'AdapterLoadError';
    this.platformId = platformId;
  }
}

export function hasAdapter(platformId: string): boolean {
  return ADAPTER_IDS.has(platformId);
}

export async function loadAdapter(platformId: string): Promise<PlatformAdapter> {
  if (!ADAPTER_IDS.has(platformId))
    throw new AdapterLoadError(platformId, `no adapter for platform ${platformId}`);
  let mod: AdapterModule;
  try {
    mod = (await import(moduleUrl(platformId))) as AdapterModule;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const repoRoot = new URL('../../', import.meta.url).pathname;
    throw new AdapterLoadError(
      platformId,
      `adapter module failed to load: ${message.replaceAll(repoRoot, '')}`,
    );
  }
  const adapter = mod.adapter;
  if (!adapter || typeof adapter.run !== 'function' || typeof adapter.sources !== 'function') {
    throw new AdapterLoadError(platformId, 'adapter module does not export a valid `adapter`');
  }
  if (adapter.id !== platformId) {
    throw new AdapterLoadError(platformId, `adapter id ${adapter.id} does not match ${platformId}`);
  }
  return adapter;
}
