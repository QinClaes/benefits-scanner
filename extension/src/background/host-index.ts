/**
 * In-memory catalogue of the enabled platforms' cached feeds: unified HostIndex + offers by id + overlays.
 * Rebuilt lazily after any change (and on every worker wake, since memory is lost).
 */
import { HostIndex, type HostMatch, pageHostname } from '@benefits-scanner/matching';
import type { Offer, PlatformDescriptor, TranslationOverlay } from '@benefits-scanner/schema';
import type { Settings } from '../shared/messages.ts';
import type { Ctx } from './env.ts';
import { overlayLanguage } from './language.ts';
import { bundledDescriptors } from './registry.ts';
import { readFeeds, readOverlay, readSettings } from './store.ts';

export interface PlatformData {
  descriptor: PlatformDescriptor;
  offers: readonly Offer[];
  overlay: TranslationOverlay | null;
}

export interface Catalog {
  settings: Settings;
  /** Enabled platforms with a cached feed, in bundled display order. */
  platforms: ReadonlyMap<string, PlatformData>;
  offers: ReadonlyMap<string, { platformId: string; offer: Offer }>;
  hostIndex: HostIndex;
}

export function invalidateCatalog(ctx: Ctx): void {
  ctx.state.catalog = null;
  ctx.state.catalogGeneration += 1;
}

export async function buildCatalog(ctx: Ctx): Promise<Catalog> {
  const settings = await readSettings(ctx);
  const enabled = new Set(settings.enabledPlatforms);
  const descriptors = bundledDescriptors().filter((d) => enabled.has(d.id));
  const feeds = await readFeeds(
    ctx,
    descriptors.map((d) => d.id),
  );
  const lang = overlayLanguage(settings, ctx.languages());
  const platforms = new Map<string, PlatformData>();
  const offers = new Map<string, { platformId: string; offer: Offer }>();
  const hostIndex = new HostIndex();
  for (const descriptor of descriptors) {
    const cached = feeds.get(descriptor.id);
    if (!cached) continue;
    const overlay = lang ? ((await readOverlay(ctx, descriptor.id, lang))?.overlay ?? null) : null;
    platforms.set(descriptor.id, { descriptor, offers: cached.feed.offers, overlay });
    for (const offer of cached.feed.offers) offers.set(offer.id, { platformId: descriptor.id, offer });
    hostIndex.add(descriptor.id, cached.feed.offers);
  }
  return { settings, platforms, offers, hostIndex };
}

export function getCatalog(ctx: Ctx): Promise<Catalog> {
  if (ctx.state.catalog) return ctx.state.catalog as Promise<Catalog>;
  const generation = ctx.state.catalogGeneration;
  const promise = buildCatalog(ctx);
  ctx.state.catalog = promise;
  promise.catch(() => {
    if (ctx.state.catalog === promise) ctx.state.catalog = null;
  });
  // An invalidation during the build must not leave a stale catalogue cached.
  void promise.then(() => {
    if (ctx.state.catalogGeneration !== generation && ctx.state.catalog === promise) ctx.state.catalog = null;
  });
  return promise;
}

export interface HostLookup {
  hostname: string | null;
  matches: HostMatch[];
}

export function lookupUrl(catalog: Catalog, url: string | undefined): HostLookup {
  const hostname = url ? pageHostname(url) : null;
  return { hostname, matches: hostname ? catalog.hostIndex.matchHost(hostname) : [] };
}
