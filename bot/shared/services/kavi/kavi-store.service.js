'use strict';
/**
 * kavi-store — the Kavi document index, kept in Rumi's own Postgres database
 * (DATABASE_URL, with the pgvector extension).
 *
 * The Kavi RAG service (Local RAG in service mode) extracts, chunks and embeds
 * documents, then hands the finished chunks to Rumi through /api/kavi/store/*;
 * this module writes and searches them. Only Rumi holds the database
 * credentials. The table matches Local RAG's pgvector_sync.py (`rag_chunks`),
 * so rows written by either side are readable by the other.
 *
 * Every search is restricted to one tenant AND a list of version ids — no
 * tenant or no versions means no results, never "everything".
 *
 * @module services/kavi/kavi-store
 */

const TABLE = 'rag_chunks';
const DIMENSIONS = 1536; // text-embedding-3-small
const TENANT = /^[a-z0-9][a-z0-9-]{0,62}$/;
const COLUMNS = ['tenant', 'version_id', 'resource_id', 'title', 'version', 'page', 'chapter', 'chunk_index', 'source'];

let pool = null;
let ready = null;

function db() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  }
  return pool;
}

/** Create the extension and table once per process. */
function ensure() {
  ready = ready || (async () => {
    const p = db();
    await p.query('CREATE EXTENSION IF NOT EXISTS vector');
    await p.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      id TEXT PRIMARY KEY, collection TEXT NOT NULL, tenant TEXT, version_id TEXT, resource_id TEXT,
      title TEXT, version INTEGER, page INTEGER, chapter TEXT, chunk_index INTEGER, source TEXT,
      content TEXT NOT NULL, metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      embedding vector(${DIMENSIONS}) NOT NULL, content_hash TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await p.query(`CREATE INDEX IF NOT EXISTS ${TABLE}_tenant_version ON ${TABLE} (tenant, version_id)`);
    await p.query(`CREATE INDEX IF NOT EXISTS ${TABLE}_collection ON ${TABLE} (collection)`);
    await p.query(`CREATE INDEX IF NOT EXISTS ${TABLE}_embedding ON ${TABLE} USING hnsw (embedding vector_cosine_ops)`);
  })().catch((error) => { ready = null; throw error; });
  return ready;
}

const vectorLiteral = (embedding) => {
  if (!Array.isArray(embedding) || embedding.length !== DIMENSIONS || !embedding.every(Number.isFinite)) {
    throw new Error(`embedding must be ${DIMENSIONS} numbers`);
  }
  return `[${embedding.join(',')}]`;
};
const toInt = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)));

/** Insert or replace chunks. Each row: { id, collection, content, metadata, embedding, contentHash }. */
async function upsert(rows) {
  await ensure();
  let written = 0;
  for (const row of rows) {
    const meta = row.metadata || {};
    if (!TENANT.test(String(meta.tenant || '')) || meta.version_id === undefined || !row.id || !row.content) {
      throw new Error('each row needs id, content, metadata.tenant and metadata.version_id');
    }
    const v = Object.fromEntries(COLUMNS.map((k) => [k, meta[k] === undefined ? null : meta[k]]));
    await db().query(
      `INSERT INTO ${TABLE} (id, collection, tenant, version_id, resource_id, title, version, page, chapter,
          chunk_index, source, content, metadata, embedding, content_hash, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::vector,$15, now())
       ON CONFLICT (id) DO UPDATE SET collection=EXCLUDED.collection, tenant=EXCLUDED.tenant,
          version_id=EXCLUDED.version_id, resource_id=EXCLUDED.resource_id, title=EXCLUDED.title,
          version=EXCLUDED.version, page=EXCLUDED.page, chapter=EXCLUDED.chapter,
          chunk_index=EXCLUDED.chunk_index, source=EXCLUDED.source, content=EXCLUDED.content,
          metadata=EXCLUDED.metadata, embedding=EXCLUDED.embedding, content_hash=EXCLUDED.content_hash,
          updated_at=now()`,
      [String(row.id), String(row.collection || ''), v.tenant, v.version_id === null ? null : String(v.version_id),
        v.resource_id === null ? null : String(v.resource_id), v.title, toInt(v.version), toInt(v.page), v.chapter,
        toInt(v.chunk_index), v.source, String(row.content), JSON.stringify(meta), vectorLiteral(row.embedding),
        String(row.contentHash || '')],
    );
    written += 1;
  }
  return written;
}

/** Delete one tenant's document version. Returns the number of rows removed. */
async function deleteVersion(tenant, versionId) {
  if (!TENANT.test(String(tenant || ''))) throw new Error('invalid tenant');
  await ensure();
  const r = await db().query(`DELETE FROM ${TABLE} WHERE tenant = $1 AND version_id = $2`, [tenant, String(versionId)]);
  return r.rowCount;
}

/** Nearest chunks for one tenant, limited to versionIds; cosine score 0..1. */
async function search({ collection, tenant, versionIds, embedding, k = 5 }) {
  const versions = (versionIds || []).map(String);
  if (!TENANT.test(String(tenant || '')) || !versions.length) return [];
  await ensure();
  const q = vectorLiteral(embedding);
  const r = await db().query(
    `SELECT id, content, title, version, version_id, page, chapter, 1 - (embedding <=> $1::vector) AS score
       FROM ${TABLE}
      WHERE collection = $2 AND tenant = $3 AND version_id = ANY($4::text[])
      ORDER BY embedding <=> $1::vector LIMIT $5`,
    [q, String(collection || ''), tenant, versions, Math.min(Math.max(toInt(k) || 5, 1), 20)],
  );
  return r.rows.map((x) => ({ ...x, score: Number(x.score) }));
}

/** Row count (for the RAG service's health check). */
async function count() {
  await ensure();
  const r = await db().query(`SELECT count(*)::int AS n FROM ${TABLE}`);
  return r.rows[0].n;
}

/** A page of one collection's rows, embeddings included (the RAG service refills its cache from this). */
async function page({ collection, offset = 0, limit = 200 }) {
  await ensure();
  const r = await db().query(
    `SELECT id, content, metadata, embedding::text AS embedding FROM ${TABLE}
      WHERE collection = $1 ORDER BY id OFFSET $2 LIMIT $3`,
    [String(collection || ''), Math.max(toInt(offset) || 0, 0), Math.min(Math.max(toInt(limit) || 200, 1), 500)],
  );
  return r.rows.map((x) => ({ ...x, embedding: JSON.parse(x.embedding) }));
}

/** Test helper. */
function _setPool(p) { pool = p; ready = null; }

module.exports = { upsert, deleteVersion, search, count, page, TABLE, DIMENSIONS, _setPool };
