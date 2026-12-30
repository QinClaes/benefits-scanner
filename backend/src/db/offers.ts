/** Offer rows (+ their AI-verified domains) and snapshots. */
import type { TranslationLanguage } from '@benefits-scanner/schema';
import type { VerifiedDomain } from '../ai-contract.ts';
import type { DomainCandidate, ScrapedOffer, ScrapedOfferData } from '../contract.ts';
import type { Db } from './index.ts';
import { json, nnum, nstr, num, type Row, str } from './rows.ts';

export type OfferState = 'active' | 'removed';
export type Curated = NonNullable<ScrapedOffer['curated']>;

export interface StoredOffer {
  platformId: string;
  localId: string;
  id: string;
  data: ScrapedOfferData;
  dataHash: string;
  contentHash: string;
  inputHash: string;
  /** input_hash for which AI enrichment last produced a result (null = never enriched). */
  aiInputHash: string | null;
  scrapedDomains: DomainCandidate[];
  curated: Curated | null;
  adapterState: Record<string, unknown>;
  /** Quarantine reason of the latest observation (the offer is then not published until valid again). */
  quarantined: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  missedRuns: number;
  state: OfferState;
  removedAt: string | null;
  /** Rows of offer_domains with basis ai_verified. */
  aiDomains: VerifiedDomain[];
}

const toOffer = (row: Row): Omit<StoredOffer, 'aiDomains'> => ({
  platformId: str(row, 'platform_id'),
  localId: str(row, 'local_id'),
  id: str(row, 'id'),
  data: json<ScrapedOfferData>(row, 'data_json', {} as ScrapedOfferData),
  dataHash: str(row, 'data_hash'),
  contentHash: str(row, 'content_hash'),
  inputHash: str(row, 'input_hash'),
  aiInputHash: nstr(row, 'ai_input_hash'),
  scrapedDomains: json<DomainCandidate[]>(row, 'scraped_domains_json', []),
  curated: json<Curated | null>(row, 'curated_json', null),
  adapterState: json<Record<string, unknown>>(row, 'adapter_state_json', {}),
  quarantined: nstr(row, 'quarantined'),
  firstSeenAt: str(row, 'first_seen_at'),
  lastSeenAt: str(row, 'last_seen_at'),
  missedRuns: num(row, 'missed_runs'),
  state: str(row, 'state') as OfferState,
  removedAt: nstr(row, 'removed_at'),
});

/** All offers of a platform (any state), keyed by localId, with their AI-verified domains. */
export function loadOffers(db: Db, platformId: string): Map<string, StoredOffer> {
  const map = new Map<string, StoredOffer>();
  for (const row of db.prepare('SELECT * FROM offers WHERE platform_id = ?').all(platformId)) {
    const offer = toOffer(row);
    map.set(offer.localId, { ...offer, aiDomains: [] });
  }
  const domains = db
    .prepare(
      `SELECT local_id, hostname, include_subdomains, relationship, evidence_url, checked_at FROM offer_domains
       WHERE platform_id = ? AND basis = 'ai_verified' ORDER BY local_id, hostname`,
    )
    .all(platformId);
  for (const row of domains) {
    const offer = map.get(str(row, 'local_id'));
    if (!offer) continue;
    offer.aiDomains.push({
      hostname: str(row, 'hostname'),
      includeSubdomains: num(row, 'include_subdomains') === 1,
      relationship: str(row, 'relationship') as VerifiedDomain['relationship'],
      evidenceUrl: nstr(row, 'evidence_url'),
      checkedAt: str(row, 'checked_at'),
    });
  }
  return map;
}

/** Upserts offers and replaces their AI-verified domain rows. Call inside a transaction. */
export function saveOffers(db: Db, offers: Iterable<StoredOffer>): void {
  const upsert = db.prepare(
    `INSERT INTO offers (platform_id, local_id, id, data_json, data_hash, content_hash, input_hash, ai_input_hash,
       scraped_domains_json, curated_json, adapter_state_json, quarantined, first_seen_at, last_seen_at,
       missed_runs, state, removed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(platform_id, local_id) DO UPDATE SET id = excluded.id, data_json = excluded.data_json,
       data_hash = excluded.data_hash, content_hash = excluded.content_hash, input_hash = excluded.input_hash,
       ai_input_hash = excluded.ai_input_hash, scraped_domains_json = excluded.scraped_domains_json,
       curated_json = excluded.curated_json, adapter_state_json = excluded.adapter_state_json,
       quarantined = excluded.quarantined, first_seen_at = excluded.first_seen_at,
       last_seen_at = excluded.last_seen_at, missed_runs = excluded.missed_runs, state = excluded.state,
       removed_at = excluded.removed_at`,
  );
  const clear = db.prepare(
    "DELETE FROM offer_domains WHERE platform_id = ? AND local_id = ? AND basis = 'ai_verified'",
  );
  const insertDomain = db.prepare(
    `INSERT OR REPLACE INTO offer_domains (platform_id, local_id, basis, hostname, include_subdomains, relationship,
       evidence_url, checked_at) VALUES (?, ?, 'ai_verified', ?, ?, ?, ?, ?)`,
  );
  for (const offer of offers) {
    upsert.run(
      offer.platformId,
      offer.localId,
      offer.id,
      JSON.stringify(offer.data),
      offer.dataHash,
      offer.contentHash,
      offer.inputHash,
      offer.aiInputHash,
      JSON.stringify(offer.scrapedDomains),
      offer.curated ? JSON.stringify(offer.curated) : null,
      JSON.stringify(offer.adapterState),
      offer.quarantined,
      offer.firstSeenAt,
      offer.lastSeenAt,
      offer.missedRuns,
      offer.state,
      offer.removedAt,
    );
    clear.run(offer.platformId, offer.localId);
    for (const domain of offer.aiDomains) {
      insertDomain.run(
        offer.platformId,
        offer.localId,
        domain.hostname,
        domain.includeSubdomains ? 1 : 0,
        domain.relationship,
        domain.evidenceUrl,
        domain.checkedAt,
      );
    }
  }
}

export function countActiveOffers(db: Db, platformId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM offers WHERE platform_id = ? AND state = 'active'")
    .get(platformId);
  return row ? num(row, 'n') : 0;
}

// ---------------------------------------------------------------------------------------------
// snapshots

export interface SnapshotOverlayRow {
  language: TranslationLanguage;
  sha256: string;
  bytes: number;
  body: string;
}

export interface SnapshotRow {
  id: string;
  platformId: string;
  runId: number | null;
  generatedAt: string;
  sha256: string;
  bytes: number;
  offerCount: number;
  healthStatus: string;
  sourceCheckedAt: string | null;
  feedJson: string;
  publishedAt: string | null;
}

const toSnapshot = (row: Row): SnapshotRow => ({
  id: str(row, 'id'),
  platformId: str(row, 'platform_id'),
  runId: nnum(row, 'run_id'),
  generatedAt: str(row, 'generated_at'),
  sha256: str(row, 'sha256'),
  bytes: num(row, 'bytes'),
  offerCount: num(row, 'offer_count'),
  healthStatus: str(row, 'health_status'),
  sourceCheckedAt: nstr(row, 'source_checked_at'),
  feedJson: str(row, 'feed_json'),
  publishedAt: nstr(row, 'published_at'),
});

export function insertSnapshot(db: Db, snapshot: SnapshotRow, overlays: readonly SnapshotOverlayRow[]): void {
  db.prepare(
    `INSERT INTO snapshots (id, platform_id, run_id, generated_at, sha256, bytes, offer_count, health_status,
       source_checked_at, feed_json, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    snapshot.id,
    snapshot.platformId,
    snapshot.runId,
    snapshot.generatedAt,
    snapshot.sha256,
    snapshot.bytes,
    snapshot.offerCount,
    snapshot.healthStatus,
    snapshot.sourceCheckedAt,
    snapshot.feedJson,
    snapshot.publishedAt,
  );
  const insertOverlay = db.prepare(
    'INSERT INTO snapshot_overlays (snapshot_id, language, sha256, bytes, body) VALUES (?, ?, ?, ?, ?)',
  );
  for (const overlay of overlays) {
    insertOverlay.run(snapshot.id, overlay.language, overlay.sha256, overlay.bytes, overlay.body);
  }
}

export function getSnapshot(db: Db, id: string): SnapshotRow | null {
  const row = db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id);
  return row ? toSnapshot(row) : null;
}

export function getSnapshotOverlays(db: Db, snapshotId: string): SnapshotOverlayRow[] {
  return db
    .prepare(
      'SELECT language, sha256, bytes, body FROM snapshot_overlays WHERE snapshot_id = ? ORDER BY language',
    )
    .all(snapshotId)
    .map((row) => ({
      language: str(row, 'language') as TranslationLanguage,
      sha256: str(row, 'sha256'),
      bytes: num(row, 'bytes'),
      body: str(row, 'body'),
    }));
}

/** Latest generatedAt of any snapshot of the platform (the rollback floor for the next one). */
export function latestSnapshotGeneratedAt(db: Db, platformId: string): string | null {
  const row = db
    .prepare('SELECT generated_at FROM snapshots WHERE platform_id = ? ORDER BY generated_at DESC LIMIT 1')
    .get(platformId);
  return row ? str(row, 'generated_at') : null;
}
