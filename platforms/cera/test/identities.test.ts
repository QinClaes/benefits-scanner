import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { isIntermediary, validHostname } from '@benefits-scanner/matching';
import type { OfferSource } from '@benefits-scanner/schema';
import {
  type BindingInput,
  type Identity,
  MAX_RULES,
  type ProductBinding,
  REGISTRY,
  type ReferenceBinding,
  reviewedDomains,
  skuForLocalId,
  validateRegistry,
} from '../ingest/identities.ts';
import { CHECKED } from './helpers.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);
const entryNamed = (name: string): Identity => {
  const entry = REGISTRY.identities.find((e) => e.name === name);
  assert.ok(entry, name);
  return entry;
};

function productInput(binding: ProductBinding): BindingInput {
  return {
    localId: binding.localId,
    sku: binding.sku,
    url: binding.url,
    data: {
      title: binding.title,
      redemption: {
        channels: ['unknown'],
        countries: [],
        steps: [],
        restrictions: binding.requiredRestriction
          ? [`*De vouchers zijn ${binding.requiredRestriction}.`]
          : [],
        expiresOn: null,
      },
      sources: [{ type: 'catalogue', url: binding.url, checkedAt: CHECKED }],
    },
    linkHosts: {},
  };
}

function referenceInput(binding: ReferenceBinding): BindingInput {
  const source: OfferSource = { type: binding.source.type, url: binding.source.url, checkedAt: CHECKED };
  if (binding.source.page !== undefined) source.page = binding.source.page;
  return {
    localId: binding.localId,
    sku: null,
    url: binding.url,
    data: {
      title: 'reference',
      redemption: { channels: ['unknown'], countries: [], steps: [], restrictions: [], expiresOn: null },
      sources: [source],
    },
    linkHosts: {},
  };
}

const hosts = (input: BindingInput) => reviewedDomains(input).map((d) => d.hostname);

test('registry v2 is well-formed: unique ids, public evidence and exact-host rules', () => {
  assert.equal(REGISTRY.version, 2);
  assert.ok(REGISTRY.identities.length >= 100);
  for (const entry of REGISTRY.identities) {
    assert.equal(new URL(entry.evidence.url).protocol, 'https:', entry.name);
    assert.ok(entry.evidence.excerpt.length > 20, entry.name);
    assert.match(entry.evidence.reviewedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(new Set(entry.hosts).size, entry.hosts.length, entry.name);
    for (const host of entry.hosts) {
      assert.equal(validHostname(host), true, host);
      if (isIntermediary(host)) assert.equal(entry.relationship, 'direct_platform_benefit', host);
    }
    for (const p of entry.products) {
      assert.equal(p.localId, `sku:${hash(p.sku)}`);
      assert.match(`cera:${p.localId}`, /^[a-z0-9][a-zA-Z0-9._:-]{2,159}$/);
      assert.equal(skuForLocalId(p.localId), p.sku);
    }
    for (const r of entry.references) {
      assert.equal(r.localId, `url:${hash(r.url)}`);
      assert.match(`cera:${r.localId}`, /^[a-z0-9][a-zA-Z0-9._:-]{2,159}$/);
    }
  }
});

test('every binding maps exactly its hosts and nothing on a changed id, URL, title, SKU or source', () => {
  for (const entry of REGISTRY.identities) {
    for (const binding of entry.products) {
      const input = productInput(binding);
      const rules = reviewedDomains(input);
      for (const host of entry.hosts)
        assert.ok(
          rules.some((r) => r.hostname === host),
          `${entry.name}: ${host}`,
        );
      assert.ok(rules.every((r) => r.includeSubdomains === false && r.evidenceUrl === binding.url));
      assert.ok(rules.length <= MAX_RULES);
      const changed: BindingInput[] = [
        { ...input, localId: `${input.localId}0` },
        { ...input, url: `${input.url}-new` },
        { ...input, sku: 'other_promotion' },
        { ...input, data: { ...input.data, title: `${binding.title} new edition` } },
        { ...input, data: { ...input.data, sources: [] } },
        {
          ...input,
          data: { ...input.data, sources: [{ type: 'webshop', url: binding.url, checkedAt: CHECKED }] },
        },
      ];
      for (const variant of changed) assert.deepEqual(hosts(variant), [], `${entry.name}: wrong binding`);
    }
    for (const binding of entry.references) {
      const input = referenceInput(binding);
      const rules = reviewedDomains(input);
      for (const host of entry.hosts)
        assert.ok(
          rules.some((r) => r.hostname === host),
          `${entry.name}: ${host}`,
        );
      assert.ok(rules.every((r) => r.evidenceUrl === binding.source.url));
      const source = input.data.sources?.[0] as OfferSource;
      const changed: BindingInput[] = [
        { ...input, localId: `${input.localId}0` },
        { ...input, url: `${input.url}-new` },
        {
          ...input,
          data: {
            ...input.data,
            sources: [{ ...source, url: `${source.url.replace('.html', '-other.html')}?other` }],
          },
        },
        {
          ...input,
          data: {
            ...input.data,
            sources: [
              ...(input.data.sources ?? []),
              { type: 'catalogue', url: binding.url, checkedAt: CHECKED },
            ],
          },
        },
      ];
      if (source.page !== undefined) {
        changed.push({ ...input, data: { ...input.data, sources: [{ ...source, page: source.page + 1 }] } });
      }
      for (const variant of changed) assert.deepEqual(hosts(variant), [], `${entry.name}: wrong binding`);
    }
  }
});

test('Foot Locker requires the exact in-store restriction wording', () => {
  const binding = entryNamed('Foot Locker Belgium').products[0] as ProductBinding;
  assert.equal(
    binding.requiredRestriction,
    'enkel inwisselbaar in Belgische Foot Locker-winkels (niet via de online store)',
  );
  const input = productInput(binding);
  assert.deepEqual(hosts(input), ['footlocker.be', 'www.footlocker.be']);
  const redemption = input.data.redemption as NonNullable<BindingInput['data']['redemption']>;
  assert.deepEqual(
    hosts({ ...input, data: { ...input.data, redemption: { ...redemption, restrictions: [] } } }),
    [],
  );
  const online = { ...redemption, restrictions: ['De vouchers zijn ook online inwisselbaar.'] };
  assert.deepEqual(hosts({ ...input, data: { ...input.data, redemption: online } }), []);
});

test('shared platforms need explicit direct-platform benefits; shared promotions map several merchants', () => {
  const bol = reviewedDomains(productInput(entryNamed('bol').products[0] as ProductBinding));
  assert.deepEqual(
    bol.map((r) => [r.hostname, r.relationship]),
    [['www.bol.com', 'direct_platform_benefit']],
  );
  const colruyt = productInput(entryNamed('Colruyt').products[0] as ProductBinding);
  assert.deepEqual(hosts(colruyt).sort(), ['www.bioplanet.be', 'www.colruyt.be']);
  for (const [name, badHost] of [
    ['WONDR care', 'wondr.be'],
    ['Wintertijd Leuven / Botanique Magique', 'ticketshop.ticketmatic.com'],
  ] as const) {
    const entry = entryNamed(name);
    const input = entry.products[0]
      ? productInput(entry.products[0])
      : referenceInput(entry.references[0] as ReferenceBinding);
    assert.ok(hosts(input).length, name);
    assert.equal(hosts(input).includes(badHost), false, name);
  }
});

test('reviewed direct links need the host in the reviewed field of that SKU', () => {
  const rule = REGISTRY.directLinks.find((r) => r.sku === '2026_09_Neuhaus');
  assert.ok(rule);
  const input: BindingInput = {
    localId: 'sku:e7521b3d78e1b372f35abcba87a0c03e',
    sku: rule.sku,
    url: 'https://voordelen.cera.coop/neuhaus',
    data: { title: 'Neuhaus', sources: [] },
    linkHosts: { [rule.field]: [rule.hostname] },
  };
  assert.deepEqual(
    reviewedDomains(input).map((r) => [r.hostname, r.relationship]),
    [['www.neuhauschocolates.com', 'merchant']],
  );
  assert.deepEqual(hosts({ ...input, linkHosts: { dates_description: [rule.hostname] } }), []);
  assert.deepEqual(hosts({ ...input, linkHosts: { [rule.field]: ['neuhauschocolates.com.evil.be'] } }), []);
  assert.deepEqual(hosts({ ...input, sku: 'Other_Neuhaus' }), []);
});

test('rules are capped at 20 and the registry validator refuses unreviewable entries', () => {
  const big: Identity = {
    name: 'Synthetic',
    hosts: Array.from({ length: 20 }, (_, i) => `host-${i}.be`),
    relationship: 'merchant',
    evidence: {
      url: 'https://example.com/',
      excerpt: 'Synthetic reviewed evidence excerpt.',
      reviewedOn: '2026-12-30',
    },
    products: [{ sku: 'x', localId: `sku:${hash('x')}`, url: 'https://voordelen.cera.coop/x', title: 'X' }],
    references: [],
  };
  const registry = validateRegistry({
    version: 2,
    identities: [big, { ...big, name: 'Second', hosts: ['extra.be'] }],
    directLinks: [],
  });
  const input = productInput(big.products[0] as ProductBinding);
  assert.equal(reviewedDomains(input, registry).length, 20);
  const bad = (patch: Partial<Identity>) => ({
    version: 2,
    identities: [{ ...big, ...patch }],
    directLinks: [],
  });
  assert.throws(() => validateRegistry(bad({ hosts: ['not a host'] })), /invalid host/);
  assert.throws(() => validateRegistry(bad({ hosts: ['www.booking.com'] })), /intermediary/);
  assert.throws(
    () => validateRegistry(bad({ evidence: { url: 'http://x', excerpt: '', reviewedOn: '' } })),
    /evidence/,
  );
  assert.throws(
    () => validateRegistry(bad({ products: [{ ...(big.products[0] as ProductBinding), sku: 'y' }] })),
    /does not match/,
  );
  assert.throws(() => validateRegistry(bad({ products: [], references: [] })), /no bindings/);
});
