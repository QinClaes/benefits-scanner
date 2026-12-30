import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HostIndex, type IndexableRule } from '../src/index.ts';

const rule = (
  hostname: string,
  includeSubdomains = false,
  relationship: IndexableRule['relationship'] = 'merchant',
) => ({
  hostname,
  includeSubdomains,
  relationship,
});

describe('HostIndex', () => {
  it('matches exact hostnames', () => {
    const index = new HostIndex();
    index.add('cera', [{ id: 'cera:a', matching: [rule('footlocker.be')] }]);
    assert.deepEqual(index.matchHost('footlocker.be'), [{ platformId: 'cera', offerId: 'cera:a' }]);
    assert.deepEqual(index.matchHost('notfootlocker.be'), []);
    assert.deepEqual(index.matchHost('be'), []);
    assert.equal(index.size, 1);
  });

  it('walks parent labels only for includeSubdomains rules', () => {
    const index = new HostIndex();
    index.add('p', [
      { id: 'p:sub', matching: [rule('adidas.com', true)] },
      { id: 'p:exact', matching: [rule('nike.com', false)] },
    ]);
    assert.deepEqual(index.matchHost('shop.eu.adidas.com'), [{ platformId: 'p', offerId: 'p:sub' }]);
    assert.deepEqual(index.matchHost('adidas.com'), [{ platformId: 'p', offerId: 'p:sub' }]);
    assert.deepEqual(index.matchHost('shop.nike.com'), []);
    assert.deepEqual(index.matchHost('nike.com'), [{ platformId: 'p', offerId: 'p:exact' }]);
  });

  it('does not match a parent of a rule hostname', () => {
    const index = new HostIndex();
    index.add('p', [{ id: 'p:1', matching: [rule('winter.adventure-valley.be', true)] }]);
    assert.deepEqual(index.matchHost('adventure-valley.be'), []);
    assert.deepEqual(index.matchHost('tickets.winter.adventure-valley.be'), [
      { platformId: 'p', offerId: 'p:1' },
    ]);
  });

  it('normalises www. on both sides', () => {
    const index = new HostIndex();
    index.add('cera', [{ id: 'cera:m', matching: [rule('www.mediamarkt.be')] }]);
    assert.deepEqual(index.matchUrl('https://www.mediamarkt.be/nl/'), [
      { platformId: 'cera', offerId: 'cera:m' },
    ]);
    assert.deepEqual(index.matchUrl('https://mediamarkt.be/'), [{ platformId: 'cera', offerId: 'cera:m' }]);
    assert.deepEqual(index.matchUrl('https://shop.mediamarkt.be/'), []);
  });

  it('drops intermediaries unless they are a direct platform benefit', () => {
    const index = new HostIndex();
    index.add('b', [
      { id: 'b:event', matching: [rule('apps.ticketmatic.com'), rule('bol.com', true)] },
      { id: 'b:bol', matching: [rule('bol.com', true, 'direct_platform_benefit')] },
    ]);
    assert.deepEqual(index.matchHost('apps.ticketmatic.com'), []);
    assert.deepEqual(index.matchHost('www.bol.com'), [{ platformId: 'b', offerId: 'b:bol' }]);
    assert.equal(index.size, 1);
  });

  it('skips invalid hostnames', () => {
    const index = new HostIndex();
    index.add('p', [{ id: 'p:1', matching: [rule('Example.com'), rule('127.0.0.1'), rule('x.local')] }]);
    assert.equal(index.size, 0);
  });

  it('returns matches from multiple platforms', () => {
    const index = new HostIndex();
    index.add('benefitsatwork', [{ id: 'benefitsatwork:1', matching: [rule('adidas.be', true)] }]);
    index.add('cera', [{ id: 'cera:2', matching: [rule('adidas.be')] }]);
    assert.deepEqual(index.matchHost('adidas.be'), [
      { platformId: 'benefitsatwork', offerId: 'benefitsatwork:1' },
      { platformId: 'cera', offerId: 'cera:2' },
    ]);
  });

  it('deduplicates an offer with several rules hitting the same host', () => {
    const index = new HostIndex();
    index.add('cera', [
      { id: 'cera:f', matching: [rule('footlocker.be'), rule('www.footlocker.be')] },
      { id: 'cera:g', matching: [rule('footlocker.be', true), rule('nl.footlocker.be')] },
    ]);
    assert.equal(index.size, 3);
    assert.deepEqual(index.matchHost('footlocker.be'), [
      { platformId: 'cera', offerId: 'cera:f' },
      { platformId: 'cera', offerId: 'cera:g' },
    ]);
    assert.deepEqual(index.matchHost('nl.footlocker.be'), [{ platformId: 'cera', offerId: 'cera:g' }]);
  });

  it('upgrades a duplicate entry to includeSubdomains', () => {
    const index = new HostIndex();
    index.add('p', [{ id: 'p:1', matching: [rule('shop.be'), rule('www.shop.be', true)] }]);
    assert.equal(index.size, 1);
    assert.deepEqual(index.matchHost('a.shop.be'), [{ platformId: 'p', offerId: 'p:1' }]);
  });

  it('orders exact matches before suffix matches', () => {
    const index = new HostIndex();
    index.add('p', [
      { id: 'p:parent', matching: [rule('example.be', true)] },
      { id: 'p:exact', matching: [rule('shop.example.be')] },
    ]);
    assert.deepEqual(
      index.matchHost('shop.example.be').map((m) => m.offerId),
      ['p:exact', 'p:parent'],
    );
  });

  it('matchUrl ignores non-web and invalid URLs', () => {
    const index = new HostIndex();
    index.add('p', [{ id: 'p:1', matching: [rule('example.be', true)] }]);
    assert.deepEqual(index.matchUrl('file:///example.be'), []);
    assert.deepEqual(index.matchUrl('nonsense'), []);
    assert.deepEqual(index.matchUrl('https://user:pw@example.be/'), []);
    assert.deepEqual(index.matchUrl('https://EXAMPLE.be./x'), [{ platformId: 'p', offerId: 'p:1' }]);
  });
});
