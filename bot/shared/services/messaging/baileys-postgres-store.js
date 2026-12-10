'use strict';
/**
 * The WhatsApp session in Rumi's own Postgres (BAILEYS_AUTH_STORE=postgres, DATABASE_URL).
 *
 * For hosts with no persistent disk and no lasting Redis: the login survives a
 * redeploy, so Redis can be a throwaway one inside the container (EMBED_REDIS).
 *
 * Offers the few hash commands baileys-redis-auth.js uses, plus `lock` for the
 * cross-instance lock, so both stores share the session code there. One
 * connection on purpose: writes reach the database in the order they were made,
 * and an older Signal key can never overwrite a newer one.
 *
 * `baileys_auth` holds the WhatsApp login. Treat the database like a credential.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS baileys_auth(
  session TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(session, field));
CREATE TABLE IF NOT EXISTS baileys_lock(
  name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL);`;

function newPool() {
  if (!process.env.DATABASE_URL) throw new Error('BAILEYS_AUTH_STORE=postgres needs DATABASE_URL');
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10000 });
  pool.on('error', () => { /* an idle connection dropped; the next query opens a new one */ });
  return pool;
}

function createStore(pool = newPool()) {
  let ready = null;
  const query = async (sql, params) => {
    ready = ready || pool.query(SCHEMA).catch((error) => { ready = null; throw error; });
    await ready;
    return pool.query(sql, params);
  };
  const expiry = "now() + $3::int * interval '1 millisecond'";

  return {
    async hmget(session, ...fields) {
      const { rows } = await query('SELECT field, value FROM baileys_auth WHERE session = $1 AND field = ANY($2::text[])', [session, fields]);
      const found = new Map(rows.map((r) => [r.field, r.value]));
      return fields.map((f) => (found.has(f) ? found.get(f) : null));
    },
    async hget(session, field) { return (await this.hmget(session, field))[0]; },
    async hexists(session, field) { return (await this.hget(session, field)) === null ? 0 : 1; },
    async hset(session, field, value) {
      await query(`INSERT INTO baileys_auth(session, field, value) VALUES($1, $2, $3)
        ON CONFLICT(session, field) DO UPDATE SET value = EXCLUDED.value`, [session, field, value]);
    },
    async hdel(session, field) { await query('DELETE FROM baileys_auth WHERE session = $1 AND field = $2', [session, field]); },
    async del(session) { await query('DELETE FROM baileys_auth WHERE session = $1', [session]); },
    lock: {
      /** Take the lock if it is free or has expired. */
      async claim(name, holder, ttlMs) {
        const r = await query(`INSERT INTO baileys_lock(name, holder, expires_at) VALUES($1, $2, ${expiry})
          ON CONFLICT(name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
            WHERE baileys_lock.expires_at < now()`, [name, holder, ttlMs]);
        return r.rowCount === 1;
      },
      /** False when another instance has taken it. */
      async renew(name, holder, ttlMs) {
        const r = await query(`UPDATE baileys_lock SET expires_at = ${expiry} WHERE name = $1 AND holder = $2`, [name, holder, ttlMs]);
        return r.rowCount === 1;
      },
      async release(name, holder) { await query('DELETE FROM baileys_lock WHERE name = $1 AND holder = $2', [name, holder]); },
    },
  };
}

module.exports = { createStore };
