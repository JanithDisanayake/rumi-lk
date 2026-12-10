/**
 * Kavi document index in Rumi's own database: the store's SQL contract and the
 * key-protected /api/kavi/store/* routes the RAG service calls.
 */

jest.mock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn() }));

const express = require('express');
const store = require('../../bot/shared/services/kavi/kavi-store.service');

const KEY = 'k3y';
const vec = (x = 0.5) => Array(store.DIMENSIONS).fill(x);

/** A pg Pool stand-in that records every query. */
function fakePool(rowsFor = () => ({ rows: [], rowCount: 0 })) {
  const calls = [];
  return { calls, query: jest.fn(async (sql, params) => { calls.push({ sql, params }); return rowsFor(sql, params); }) };
}

beforeEach(() => { process.env.KAVI_SERVICE_KEY = KEY; });

describe('kavi-store', () => {
  it('creates pgvector and the table once, then upserts with tenant/version columns', async () => {
    const pool = fakePool();
    store._setPool(pool);
    await store.upsert([{ id: 'esoft:9:0', collection: 'c', content: 'text', embedding: vec(),
      metadata: { tenant: 'esoft', version_id: 9, title: 'Science', version: 2, page: 3 } }]);
    await store.upsert([{ id: 'esoft:9:1', collection: 'c', content: 'more', embedding: vec(),
      metadata: { tenant: 'esoft', version_id: 9 } }]);
    const sql = pool.calls.map((c) => c.sql);
    expect(sql.filter((s) => s.includes('CREATE EXTENSION IF NOT EXISTS vector'))).toHaveLength(1);
    expect(sql.filter((s) => s.includes('CREATE TABLE IF NOT EXISTS rag_chunks'))).toHaveLength(1);
    const insert = pool.calls.find((c) => c.sql.includes('INSERT INTO rag_chunks'));
    expect(insert.params.slice(0, 8)).toEqual(['esoft:9:0', 'c', 'esoft', '9', null, 'Science', 2, 3]);
    expect(insert.params[13]).toMatch(/^\[0\.5,0\.5,/);
  });

  it('rejects rows without tenant/version and embeddings of the wrong size', async () => {
    store._setPool(fakePool());
    await expect(store.upsert([{ id: 'x', content: 't', embedding: vec(), metadata: { version_id: 1 } }])).rejects.toThrow(/needs/);
    await expect(store.upsert([{ id: 'x', content: 't', embedding: [1, 2], metadata: { tenant: 'esoft', version_id: 1 } }]))
      .rejects.toThrow(/must be 1536/);
  });

  it('always filters search by tenant and version ids, and returns nothing without them', async () => {
    const pool = fakePool((sql) => (sql.includes('ORDER BY distance') ? { rows: [{ id: 'a', score: '0.71' }] } : { rows: [] }));
    store._setPool(pool);
    expect(await store.search({ collection: 'c', tenant: 'esoft', versionIds: [], embedding: vec() })).toEqual([]);
    expect(await store.search({ collection: 'c', tenant: '../x', versionIds: [1], embedding: vec() })).toEqual([]);
    const rows = await store.search({ collection: 'c', tenant: 'esoft', versionIds: [1, 2], embedding: vec(), k: 99 });
    expect(rows).toEqual([{ id: 'a', score: 0.71 }]);
    const q = pool.calls.find((c) => c.sql.includes('ORDER BY distance'));
    expect(q.sql).toMatch(/tenant = \$3 AND version_id = ANY\(\$4::text\[\]\)/);
    expect(q.params.slice(1)).toEqual(['c', 'esoft', ['1', '2'], 20]);
  });

  // A filtered HNSW scan can miss a small tenant beside a large one: see the module header.
  it.each([
    ['0.8.1', 20001, true], ['0.8.1', 20000, false], ['0.7.4', 20001, false],
  ])('pgvector %s with %i allowed chunks: uses the index = %s, with the same filter', async (extversion, allowed, indexed) => {
    const pool = fakePool((sql) => {
      if (sql.includes('pg_extension')) return { rows: [{ extversion }] };
      if (sql.includes('AS allowed FROM')) return { rows: [{ allowed }] };
      return { rows: sql.includes('AS score') ? [{ id: 'a', score: '0.5' }] : [] };
    });
    const release = jest.fn();
    pool.connect = jest.fn(async () => ({ query: pool.query, release }));
    store._setPool(pool);
    expect(await store.search({ collection: 'c', tenant: 'esoft', versionIds: [1], embedding: vec() })).toEqual([{ id: 'a', score: 0.5 }]);
    expect(pool.calls.some((c) => c.sql.includes('hnsw.iterative_scan'))).toBe(indexed);
    expect(release).toHaveBeenCalledTimes(indexed ? 1 : 0);
    const q = pool.calls.find((c) => c.sql.includes('AS score'));
    expect(q.sql.includes('MATERIALIZED')).toBe(!indexed);
    expect(q.sql).toMatch(/tenant = \$3 AND version_id = ANY\(\$4::text\[\]\)/);
    expect(q.params.slice(1, 4)).toEqual(['c', 'esoft', ['1']]);
  });

  it('deletes only the named tenant version', async () => {
    const pool = fakePool((sql) => (sql.startsWith('DELETE') ? { rowCount: 3, rows: [] } : { rows: [] }));
    store._setPool(pool);
    expect(await store.deleteVersion('esoft', 9)).toBe(3);
    expect(pool.calls.find((c) => c.sql.startsWith('DELETE')).params).toEqual(['esoft', '9']);
    await expect(store.deleteVersion('', 9)).rejects.toThrow(/invalid tenant/);
  });
});

describe('/api/kavi/store routes', () => {
  let server; let base; let pool;

  beforeAll(async () => {
    jest.isolateModules(() => {
      const app = express();
      app.use('/api/kavi', require('../../bot/shared/routes/kavi.routes'));
      app.use(express.json()); // the app's global parser comes after, as in whatsapp-bot.js
      server = app.listen(0);
    });
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}/api/kavi`;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  beforeEach(() => {
    pool = fakePool((sql) => (sql.includes('count(*)') ? { rows: [{ n: 7 }] } : { rows: [], rowCount: 0 }));
    require('../../bot/shared/services/kavi/kavi-store.service')._setPool(pool);
  });

  const post = (path, body, key = KEY) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) }, body: JSON.stringify(body),
  });

  it('refuses every route without the right key, or when the key is unset', async () => {
    expect((await post('/store/search', {}, null)).status).toBe(401);
    expect((await post('/store/upsert', { rows: [] }, 'wrong')).status).toBe(401);
    expect((await fetch(`${base}/store/stats`)).status).toBe(401);
    delete process.env.KAVI_SERVICE_KEY;
    expect((await post('/store/search', {}, '')).status).toBe(401);
  });

  it('accepts a batch far larger than the 100 KB default body limit', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: `esoft:1:${i}`, collection: 'c', content: 'x'.repeat(500),
      embedding: vec(0.123456789), metadata: { tenant: 'esoft', version_id: 1 } }));
    expect(JSON.stringify({ rows }).length).toBeGreaterThan(500 * 1024);
    const res = await post('/store/upsert', { rows });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ written: 40 });
  });

  it('reports stats and returns 400 for bad rows', async () => {
    const stats = await fetch(`${base}/store/stats`, { headers: { 'x-api-key': KEY } });
    expect(await stats.json()).toEqual({ chunks: 7 });
    const bad = await post('/store/upsert', { rows: [{ id: 'x', content: 't', embedding: vec(), metadata: {} }] });
    expect(bad.status).toBe(400);
  });
});
