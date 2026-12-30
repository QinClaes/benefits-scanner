import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostIndex } from '@benefits-scanner/matching';
import benefitsatworkDescriptor from '../../../platforms/benefitsatwork/platform.json' with { type: 'json' };
import ceraDescriptor from '../../../platforms/cera/platform.json' with { type: 'json' };
import { parseFeed, translatableContent, validateDescriptor, validateFeed } from '../src/index.ts';
import { sha } from './helpers.ts';
import {
  convertBenefitsAtWork,
  convertCera,
  type LegacyBenefitsAtWorkFeed,
  type LegacyCeraFeed,
} from './legacy-convert.ts';

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'legacy', name), 'utf8')) as T;

const bawLegacy = fixture<LegacyBenefitsAtWorkFeed>('benefitsatwork-v1.json');
const ceraLegacy = fixture<LegacyCeraFeed>('cera-v1.json');
const bawPolicy = validateDescriptor(benefitsatworkDescriptor).link;
const ceraPolicy = validateDescriptor(ceraDescriptor).link;

describe('legacy Benefits@Work v1 → v2', () => {
  const converted = convertBenefitsAtWork(bawLegacy);
  const feed = validateFeed(converted, bawPolicy);
  const byId = new Map(feed.offers.map((offer) => [offer.id, offer]));

  it('validates with the bundled link policy and keeps every partner', () => {
    assert.equal(feed.offers.length, bawLegacy.partners.length);
    assert.ok(feed.offers.length >= 40);
    assert.ok(feed.offers.every((offer) => offer.link.kind === 'tenant-path'));
  });

  it('survives a JSON round trip through parseFeed', () => {
    assert.deepEqual(parseFeed(JSON.stringify(converted), bawPolicy), feed);
  });

  it('maps ids, paths, categories, logos and scraped domains', () => {
    const offer = byId.get('benefitsatwork:1010796');
    assert.ok(offer);
    const legacy = bawLegacy.partners.find((p) => p.id === '1010796');
    assert.ok(legacy);
    assert.deepEqual(offer.link, { kind: 'tenant-path', path: legacy.offerPath });
    assert.deepEqual(offer.categories, [legacy.primaryCategory]);
    assert.equal(offer.merchant.logoUrl, legacy.logoUrl);
    assert.equal(offer.matching.length, legacy.domains.length);
    assert.ok(offer.matching.every((rule) => rule.basis === 'scraped' && rule.includeSubdomains));
  });

  it('drops intermediary domains for other merchants and keeps direct platform benefits', () => {
    assert.deepEqual(byId.get('benefitsatwork:1007205')?.matching, []);
    assert.deepEqual(byId.get('benefitsatwork:1009020')?.matching, []);
    assert.deepEqual(byId.get('benefitsatwork:1011975')?.matching, []);
    const bol = byId.get('benefitsatwork:33107')?.matching;
    assert.deepEqual(bol, [
      {
        hostname: 'bol.com',
        includeSubdomains: true,
        relationship: 'direct_platform_benefit',
        basis: 'scraped',
      },
    ]);
    const dalmatiers = byId.get('benefitsatwork:1012711')?.matching.map((rule) => rule.hostname);
    assert.deepEqual(dalmatiers, ['helpcenter.beatvenues.be']);
  });

  it('sets content hashes from the translatable content', () => {
    for (const offer of feed.offers) assert.equal(offer.contentHash, sha(translatableContent(offer)));
  });
});

describe('legacy Cera v1 → v2', () => {
  const converted = convertCera(ceraLegacy);
  const feed = validateFeed(converted, ceraPolicy);
  const byId = new Map(feed.offers.map((offer) => [offer.id, offer]));

  it('validates with the bundled link policy and keeps every offer', () => {
    assert.equal(feed.offers.length, ceraLegacy.offers.length);
    assert.ok(feed.offers.length >= 40);
    assert.equal(feed.health.status, ceraLegacy.health.status);
    assert.deepEqual(feed.health.coverageGaps, ceraLegacy.health.coverageGaps);
    assert.match(feed.snapshotId, /^cera-/);
  });

  it('survives a JSON round trip through parseFeed', () => {
    assert.deepEqual(parseFeed(JSON.stringify(converted), ceraPolicy), feed);
  });

  it('carries availability, ordering, redemption, practical and sources field by field', () => {
    for (const legacy of ceraLegacy.offers) {
      const offer = byId.get(legacy.id);
      assert.ok(offer, legacy.id);
      assert.equal(offer.title, legacy.title);
      assert.equal(offer.merchant.name, legacy.merchant);
      assert.equal(offer.benefit, legacy.benefit);
      assert.equal(offer.summary, legacy.summary);
      assert.equal(offer.type, legacy.type);
      assert.deepEqual(offer.ordering, legacy.ordering);
      assert.deepEqual(offer.redemption, legacy.redemption);
      assert.deepEqual(offer.eligibility, legacy.eligibility);
      assert.equal(offer.availability?.ordering, legacy.availability.ordering);
      assert.equal(offer.availability?.stock, legacy.availability.stock);
      assert.equal(offer.availability?.verification, legacy.availability.verification);
      assert.equal(offer.availability?.reason, legacy.availability.reason);
      assert.equal(offer.availability?.checkedAt === null, legacy.availability.checkedAt === null);
      assert.deepEqual(
        offer.practical,
        legacy.practical.map(({ kind, field, text }) => ({
          kind,
          text,
          variant: field.endsWith('_summary') ? 'summary' : 'description',
        })),
      );
      assert.equal(offer.sources?.length, legacy.sources.length);
      assert.deepEqual(
        offer.sources?.map((s) => [s.type, s.url, s.edition ?? null, s.page ?? null]),
        legacy.sources.map((s) => [s.type, s.url, s.edition, s.page]),
      );
      assert.deepEqual(
        offer.matching.map((rule) => [rule.hostname, rule.includeSubdomains, rule.relationship, rule.basis]),
        legacy.matching.map((rule) => [rule.hostname, rule.includeSubdomains, rule.relationship, 'reviewed']),
      );
      assert.equal(offer.contentHash, sha(translatableContent(offer)));
    }
  });

  it('links to the detail page on either allowed Cera origin', () => {
    const origins = new Set(
      feed.offers.map((offer) => offer.link.kind === 'absolute' && new URL(offer.link.url).origin),
    );
    assert.deepEqual([...origins].sort(), ['https://voordelen.cera.coop', 'https://www.cera.coop']);
  });

  it('covers sold-out, in-store-only and dated-voucher edge cases', () => {
    assert.ok(feed.offers.some((offer) => offer.availability?.stock === 'sold_out'));
    assert.ok(feed.offers.some((offer) => offer.redemption?.channels.join() === 'in_store'));
    assert.ok(feed.offers.some((offer) => offer.redemption?.expiresOn));
    assert.ok(feed.offers.some((offer) => offer.sources?.some((s) => s.type === 'magazine' && s.page)));
  });

  it('falls back to the first source URL without a detail URL', () => {
    const legacy = structuredClone(ceraLegacy);
    const first = legacy.offers[0];
    assert.ok(first);
    first.detailUrl = null;
    const offer = validateFeed(convertCera(legacy), ceraPolicy).offers[0];
    assert.deepEqual(offer?.link, { kind: 'absolute', url: first.sources[0]?.url });
  });

  it('represents verified availability (with checkedAt)', () => {
    const legacy = structuredClone(ceraLegacy);
    const first = legacy.offers[0];
    assert.ok(first);
    first.availability = {
      ordering: 'open',
      stock: 'in_stock',
      verification: 'verified',
      checkedAt: ceraLegacy.health.sourceCheckedAt,
      reason: 'Detailpagina bevestigt bestelbaarheid.',
    };
    const offer = validateFeed(convertCera(legacy), ceraPolicy).offers[0];
    assert.equal(offer?.availability?.verification, 'verified');
    assert.ok(offer?.availability?.checkedAt);
  });
});

describe('converted legacy feeds in one HostIndex', () => {
  const index = new HostIndex();
  index.add('benefitsatwork', validateFeed(convertBenefitsAtWork(bawLegacy), bawPolicy).offers);
  index.add('cera', validateFeed(convertCera(ceraLegacy), ceraPolicy).offers);

  it('matches merchants per platform', () => {
    assert.deepEqual(index.matchUrl('https://www.footlocker.be/nl/'), [
      { platformId: 'cera', offerId: 'cera:sku:0116a1bd4d105b3f53d5e9184d4257ec' },
    ]);
    assert.deepEqual(index.matchUrl('https://www.bol.com/be/nl/'), [
      { platformId: 'benefitsatwork', offerId: 'benefitsatwork:33107' },
    ]);
  });

  it('groups matches from both platforms on a shared merchant', () => {
    const matches = index.matchUrl('https://winter.adventure-valley.be/');
    assert.deepEqual(new Set(matches.map((m) => m.platformId)), new Set(['benefitsatwork', 'cera']));
  });

  it('never matches shared intermediaries', () => {
    assert.deepEqual(index.matchUrl('https://apps.ticketmatic.com/widgets/x'), []);
    assert.deepEqual(index.matchUrl('https://shop.paylogic.com/x'), []);
    assert.deepEqual(index.matchUrl('https://eur01.safelinks.protection.outlook.com/?url=x'), []);
  });
});
