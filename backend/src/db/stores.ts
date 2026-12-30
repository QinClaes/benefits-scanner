/** SQLite implementations of the AI cache (`AiStore`) and the HTTP conditional-request cache. */
import type { TranslatedOffer, TranslationLanguage } from '@benefits-scanner/schema';
import type { AiStore } from '../ai-contract.ts';
import type { HttpCacheEntry, HttpCachePut, HttpCacheStore } from '../http/transport.ts';
import type { Db } from './index.ts';
import { json, nnum, nstr, str } from './rows.ts';

export function createSqliteAiStore(db: Db, now: () => Date = () => new Date()): AiStore {
  const getSuggestion = db.prepare(
    'SELECT model, suggested_json, verified_json FROM ai_suggestions WHERE input_hash = ? AND prompt_version = ?',
  );
  const putSuggestion = db.prepare(
    `INSERT INTO ai_suggestions (input_hash, prompt_version, model, suggested_json, verified_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(input_hash, prompt_version) DO UPDATE SET model = excluded.model,
       suggested_json = excluded.suggested_json, verified_json = excluded.verified_json,
       created_at = excluded.created_at`,
  );
  const getCheck = db.prepare(
    'SELECT result_json, checked_at FROM domain_checks WHERE hostname = ? AND brand_key = ?',
  );
  const putCheck = db.prepare(
    `INSERT INTO domain_checks (hostname, brand_key, result_json, checked_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(hostname, brand_key) DO UPDATE SET result_json = excluded.result_json,
       checked_at = excluded.checked_at`,
  );
  const getTranslation = db.prepare(
    'SELECT model, text_json FROM translations WHERE content_hash = ? AND language = ? AND prompt_version = ?',
  );
  const putTranslation = db.prepare(
    `INSERT INTO translations (content_hash, language, model, prompt_version, text_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(content_hash, language, prompt_version) DO UPDATE SET model = excluded.model,
       text_json = excluded.text_json, created_at = excluded.created_at`,
  );
  return {
    getSuggestion(inputHash, promptVersion) {
      const row = getSuggestion.get(inputHash, promptVersion);
      if (!row) return null;
      return {
        model: str(row, 'model'),
        suggested: json<unknown>(row, 'suggested_json', null),
        verified: json<unknown>(row, 'verified_json', null),
      };
    },
    putSuggestion(row) {
      putSuggestion.run(
        row.inputHash,
        row.promptVersion,
        row.model,
        JSON.stringify(row.suggested ?? null),
        JSON.stringify(row.verified ?? null),
        now().toISOString(),
      );
    },
    getDomainCheck(hostname, brandKey) {
      const row = getCheck.get(hostname, brandKey);
      return row
        ? { result: json<unknown>(row, 'result_json', null), checkedAt: str(row, 'checked_at') }
        : null;
    },
    putDomainCheck(hostname, brandKey, result) {
      putCheck.run(hostname, brandKey, JSON.stringify(result ?? null), now().toISOString());
    },
    getTranslation(contentHash, language, promptVersion) {
      const row = getTranslation.get(contentHash, language, promptVersion);
      return row ? { model: str(row, 'model'), text: json<unknown>(row, 'text_json', null) } : null;
    },
    putTranslation(row) {
      putTranslation.run(
        row.contentHash,
        row.language,
        row.model,
        row.promptVersion,
        JSON.stringify(row.text ?? null),
        now().toISOString(),
      );
    },
  };
}

/**
 * Latest stored translation per contentHash for one language (highest prompt version wins). Used by the
 * publisher so overlays can be rebuilt without an LLM.
 */
export function loadTranslations(
  db: Db,
  language: TranslationLanguage,
  contentHashes: readonly string[],
): Map<string, { model: string; text: TranslatedOffer }> {
  const out = new Map<string, { model: string; text: TranslatedOffer }>();
  if (contentHashes.length === 0) return out;
  const stmt = db.prepare(
    `SELECT model, text_json FROM translations WHERE content_hash = ? AND language = ?
     ORDER BY prompt_version DESC LIMIT 1`,
  );
  for (const hash of new Set(contentHashes)) {
    const row = stmt.get(hash, language);
    if (!row) continue;
    const text = json<unknown>(row, 'text_json', null);
    if (!text || typeof text !== 'object') continue;
    out.set(hash, { model: str(row, 'model'), text: { ...(text as TranslatedOffer), contentHash: hash } });
  }
  return out;
}

/** http_cache table. Bodies are not stored in SQLite; the transport reads them from `rawPath`. */
export function createSqliteHttpCache(db: Db): HttpCacheStore {
  const get = db.prepare('SELECT etag, last_modified, status, raw_path FROM http_cache WHERE url = ?');
  const put = db.prepare(
    `INSERT INTO http_cache (url, platform_id, etag, last_modified, status, bytes, sha256, fetched_at, raw_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET platform_id = excluded.platform_id, etag = excluded.etag,
       last_modified = excluded.last_modified, status = excluded.status, bytes = excluded.bytes,
       sha256 = excluded.sha256, fetched_at = excluded.fetched_at, raw_path = excluded.raw_path`,
  );
  return {
    get(url: string): HttpCacheEntry | null {
      const row = get.get(url);
      if (!row) return null;
      return {
        etag: nstr(row, 'etag'),
        lastModified: nstr(row, 'last_modified'),
        status: nnum(row, 'status'),
        rawPath: nstr(row, 'raw_path'),
      };
    },
    put(entry: HttpCachePut): void {
      put.run(
        entry.url,
        entry.platformId,
        entry.etag,
        entry.lastModified,
        entry.status,
        entry.bytes,
        entry.sha256,
        entry.fetchedAt,
        entry.rawPath,
      );
    },
  };
}
