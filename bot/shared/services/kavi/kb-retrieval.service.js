'use strict';
/**
 * kb-retrieval — ground a teacher's question in their organization's
 * published, authorized materials (Kavi).
 *
 * contextFor() decides, before any model call, one of three outcomes:
 *   { active: false }                       not a Kavi teacher (or feature off):
 *                                           answer as normal Rumi
 *   { active: true, refuse: true, reason }  send the fixed reply for `reason`
 *                                           (kavi-strings.js); no model call
 *   { active: true, refuse: false, context, citations, ... }
 *                                           answer with `context` appended to
 *                                           the system prompt
 *
 * Pre-generation checks (roadmap 7.2): feature on, number linked, portal
 * reachable, organization active, under quota, at least one readable version.
 * Strict organizations refuse when nothing clears the threshold; others answer
 * normally then. Search is always limited to the tenant and the version ids
 * the portal returned for this teacher — the portal decides what is
 * published, current and in the teacher's scope.
 *
 * @module services/kavi/kb-retrieval
 */

const { FEATURES, isFeatureAvailable } = require('../../config/feature-availability');
const kavi = require('./kavi-client.service');
const { logToFile } = require('../../utils/logger');

const FEATURE = FEATURES.find((f) => f.id === 'kavi_kb');

function topK(env) {
  const n = parseInt(env.KB_TOP_K, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 20) : 5;
}

function label(chunk) {
  return [chunk.title || 'Untitled', chunk.version ? `v${chunk.version}` : null, chunk.page ? `p. ${chunk.page}` : null]
    .filter(Boolean).join(' · ');
}

/** The system-prompt block: excerpts, each with the citation the model must use. */
function buildContext(institution, chunks, strict) {
  const excerpts = chunks
    .map((c, i) => `[${i + 1}] ${label(c)}${c.chapter ? ` — ${c.chapter}` : ''}\n${String(c.content || '').trim()}`)
    .join('\n\n');
  const rule = strict
    ? 'Answer ONLY from these excerpts. Do not use your own knowledge, the web, or anything not written in them, '
      + 'even if you are sure of it. If the excerpts do not contain the answer, reply only that it is not in the '
      + 'approved materials. Do not guess or add general advice.'
    : 'Prefer these excerpts. If you add anything not in them, say clearly that it is general guidance, not from the approved materials.';
  return [
    `APPROVED MATERIALS from ${institution || "the teacher's organization"} (published, authorized for this teacher):`,
    rule,
    'When you use an excerpt, end your reply with a line "Source: <citation>" using the citation shown in brackets, e.g. "Source: Grade 5 Science · v2 · p. 14".',
    '',
    excerpts,
  ].join('\n');
}

/**
 * @param {string} phone the teacher's WhatsApp number
 * @param {string} question
 * @returns {Promise<object>} see module header
 */
async function contextFor(phone, question, { env = process.env } = {}) {
  if (!FEATURE || !isFeatureAvailable(FEATURE, env)) return { active: false };

  const who = await kavi.access(phone, { env });
  if (!who.linked) return { active: false };
  if (who.unavailable) return { active: true, refuse: true, reason: 'unavailable' };
  return ground(who, question, { env });
}

/**
 * The portal's admin test chat: an institution's whole published library,
 * always strict (answers only from the documents, never outside knowledge).
 */
async function contextForTenant(tenant, question, { env = process.env } = {}) {
  if (!FEATURE || !isFeatureAvailable(FEATURE, env)) return { active: true, refuse: true, reason: 'unavailable', tenant };
  const who = await kavi.accessTenant(tenant, { env });
  if (!who) return { active: true, refuse: true, reason: 'unavailable', tenant };
  return ground(who, question, { env, forceStrict: true });
}

/** Pre-generation checks, search and context for one access result. */
async function ground(who, question, { env, forceStrict = false }) {
  const base = { active: true, tenant: who.tenant, institution: who.institution };
  if (who.active === false) return { ...base, refuse: true, reason: 'suspended' };
  if (who.overQuota) return { ...base, refuse: true, reason: 'overQuota' };

  const strict = forceStrict || (who.grounding ? who.grounding.strict !== false : true);
  const threshold = Number(who.grounding && who.grounding.threshold) || 0;
  const versionIds = (who.versions || []).map((v) => v.versionId);
  if (!versionIds.length) {
    return strict ? { ...base, refuse: true, reason: 'notInMaterials', versionIds } : { active: false };
  }

  let chunks;
  try {
    chunks = await kavi.search({ tenant: who.tenant, versionIds, query: question, topK: topK(env), threshold }, { env });
  } catch (error) {
    logToFile('⚠️ Kavi search failed', { tenant: who.tenant, error: error.message });
    return { ...base, refuse: true, reason: 'unavailable', versionIds };
  }
  chunks = chunks.filter((c) => Number(c.score) >= threshold);
  if (!chunks.length) {
    return strict ? { ...base, refuse: true, reason: 'notInMaterials', versionIds } : { active: false };
  }

  const citations = chunks.map((c) => ({ versionId: c.versionId, title: c.title, version: c.version, page: c.page }));
  return {
    ...base,
    refuse: false,
    strict,
    versionIds: [...new Set(chunks.map((c) => c.versionId))],
    citations,
    context: buildContext(who.institution, chunks, strict),
  };
}

/** Audit + usage after a Kavi teacher's question was answered or refused. */
function record(phone, grounding, question, answer) {
  if (!grounding || !grounding.active || !grounding.tenant) return;
  const event = grounding.refuse ? 'refusal' : 'answer';
  kavi.audit({
    tenant: grounding.tenant,
    phone: kavi.normalisePhone(phone) || null,
    event,
    reason: grounding.refuse ? grounding.reason : undefined,
    versionIds: grounding.versionIds || [],
    question: String(question || '').slice(0, 2000),
    answer: String(answer || '').slice(0, 4000),
  });
  if (!grounding.refuse) kavi.usage(grounding.tenant);
}

module.exports = { contextFor, contextForTenant, record, buildContext };
