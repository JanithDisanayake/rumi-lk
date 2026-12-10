'use strict';
/**
 * kavi-client — Rumi's calls to the Kavi platform.
 *
 * Two services, one shared key (`x-api-key: KAVI_SERVICE_KEY`):
 *   - the Kavi portal (KAVI_ADMIN_URL) owns organizations, documents and which
 *     teacher may read which document version: access(phone), audit(), usage()
 *   - the Kavi RAG service (KAVI_RAG_URL, Local RAG in service mode) holds the
 *     search index: search()
 *
 * access() is cached for 60 s per phone. Its failure modes are deliberate:
 *   - 404 from the portal = this number is not a Kavi teacher → normal Rumi
 *   - the portal unreachable for a number we have seen linked → `unavailable`,
 *     so the caller refuses instead of answering ungrounded (fail closed)
 *   - unreachable for a number never seen linked → treated as not linked
 * audit() and usage() are fire-and-forget: they never throw and never block.
 *
 * @module services/kavi/kavi-client
 */

const { logToFile } = require('../../utils/logger');

const CACHE_MS = 60 * 1000;
const TIMEOUT_MS = 8000;
const SEARCH_TIMEOUT_MS = 20000;

const cache = new Map(); // phone -> { at, value }
const seenLinked = new Set();

function normalisePhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  return digits;
}

function base(name, env) {
  return String(env[name] || '').trim().replace(/\/+$/, '');
}

async function call(url, { method = 'GET', body, timeoutMs = TIMEOUT_MS, env = process.env } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method,
      headers: { 'x-api-key': env.KAVI_SERVICE_KEY || '', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What this phone number may read.
 * @returns {Promise<{linked: boolean, unavailable?: boolean, tenant?: string, institution?: string,
 *   active?: boolean, grounding?: {strict: boolean, threshold: number}, overQuota?: boolean,
 *   versions?: Array<{versionId: number|string, title: string, version: number}>,
 *   library?: {tenant: string, versions: Array<{versionId: number|string, title: string, version: number}>}}>}
 *   library = shared curriculum files assigned to the institution, indexed under their own tenant
 */
async function access(phone, { env = process.env, now = Date.now() } = {}) {
  const key = normalisePhone(phone);
  if (!key) return { linked: false };
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value;

  let value;
  try {
    const res = await call(`${base('KAVI_ADMIN_URL', env)}/api/rumi/access/${key}`, { env });
    if (res.status === 404) {
      value = { linked: false };
      seenLinked.delete(key);
    } else if (res.ok) {
      value = { linked: true, ...(await res.json()) };
      seenLinked.add(key);
    } else {
      throw new Error(`HTTP ${res.status}`);
    }
  } catch (error) {
    logToFile('⚠️ Kavi access lookup failed', { error: error.message });
    // Not cached: the next message retries.
    return seenLinked.has(key) ? { linked: true, unavailable: true } : { linked: false, unavailable: true };
  }
  cache.set(key, { at: now, value });
  return value;
}

/**
 * An institution's whole published library (the portal's admin test chat).
 * Returns null when the portal is unreachable or the institution is unknown.
 */
async function accessTenant(tenant, { env = process.env } = {}) {
  const slug = String(tenant || '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return null;
  try {
    const res = await call(`${base('KAVI_ADMIN_URL', env)}/api/rumi/access/tenant/${slug}`, { env });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (error) {
    logToFile('⚠️ Kavi tenant access lookup failed', { tenant: slug, error: error.message });
    return null;
  }
}

/** Nearest chunks for one tenant's allowed versions (throws on failure). */
async function search({ tenant, versionIds, query, topK, threshold }, { env = process.env } = {}) {
  const res = await call(`${base('KAVI_RAG_URL', env)}/search`, {
    method: 'POST', env, timeoutMs: SEARCH_TIMEOUT_MS,
    body: { tenant, versionIds, query, topK, threshold },
  });
  if (!res.ok) throw new Error(`RAG search HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.chunks) ? data.chunks : [];
}

function fireAndForget(path, body, env) {
  call(`${base('KAVI_ADMIN_URL', env)}${path}`, { method: 'POST', body, env })
    .then((res) => { if (!res.ok) logToFile('⚠️ Kavi report failed', { path, status: res.status }); })
    .catch((error) => logToFile('⚠️ Kavi report failed', { path, error: error.message }));
}

/** Record a retrieval/answer/refusal event in the portal's audit log. */
function audit(event, { env = process.env } = {}) {
  fireAndForget('/api/rumi/audit', event, env);
}

/** Count one answered question against the organization's quota. */
function usage(tenant, { env = process.env } = {}) {
  fireAndForget('/api/rumi/usage', { tenant, count: 1 }, env);
}

/** Test helper: forget cached access results. */
function _reset() {
  cache.clear();
  seenLinked.clear();
}

module.exports = { access, accessTenant, search, audit, usage, normalisePhone, CACHE_MS, _reset };
