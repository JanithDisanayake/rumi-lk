'use strict';
/**
 * kb-retrieval — ground a teacher's question in their organization's
 * published, authorized materials (Kavi).
 *
 * contextFor() decides, before any model call, one of three outcomes:
 *   { active: false }                       not a Kavi teacher (or feature off):
 *                                           answer as normal Rumi
 *   { active: false, noMatch: true, ... }   a non-strict institution's question
 *                                           its materials don't cover: answer
 *                                           as normal Rumi, marked as general
 *                                           guidance (kavi-strings generalNote)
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
 * published, current and in the teacher's scope. Shared curriculum files
 * assigned to the institution come as a second list with their own tenant
 * (access `library`); each list is searched on its own and the results merged.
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

const REWRITE_TIMEOUT_MS = 8000;

/** 'si' / 'ta' when the text is written in Sinhala or Tamil script, else null. */
function scriptLanguage(text) {
  const s = String(text || '');
  const count = (re) => (s.match(re) || []).length;
  const si = count(/[\u0D80-\u0DFF]/g);
  const ta = count(/[\u0B80-\u0BFF]/g);
  if (!si && !ta) return null;
  return si >= ta ? 'si' : 'ta';
}

/** Recent user/assistant turns, oldest first, without the current question. */
function cleanHistory(history, question) {
  const turns = (Array.isArray(history) ? history : [])
    .filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, 1000) }));
  const last = turns[turns.length - 1];
  if (last && last.role === 'user' && last.content.trim() === String(question).trim()) turns.pop();
  return turns.slice(-6);
}

/**
 * One AI call as the portal stores it (POST /api/rumi/audit `usage`): tokens
 * and the model that actually ran, so the portal prices it at that model's
 * rate (Roar AI's, on LLM_PROVIDER=roar). Cost is left to the portal.
 */
function aiCall({ purpose, model, messages, completion, latencyMs, error }, { llm } = {}) {
  const client = llm || require('../llm-client');
  const usage = (completion && completion.usage) || {};
  const text = completion ? String(completion.choices?.[0]?.message?.content || '') : '';
  return {
    purpose,
    provider: client.provider || (client.getProviderInfo ? client.getProviderInfo().provider : null),
    model: String(model || ''),
    inputTokens: Number(usage.prompt_tokens) || 0,
    cachedInputTokens: Number(usage.prompt_tokens_details?.cached_tokens) || 0,
    outputTokens: Number(usage.completion_tokens) || 0,
    latencyMs: Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
    prompt: Array.isArray(messages) ? messages : null,
    response: text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim() || null,
    status: error ? 'error' : 'ok',
    error: error ? String(error.message || error).slice(0, 500) : null,
  };
}

/**
 * An onCompletion hook (OpenAIService.getResponseWithFormat) that adds the
 * answer call to `calls`, named by the model it really ran on.
 */
function collect(calls, purpose = 'answer', { llm } = {}) {
  return ({ requested, chosen, messages, completion, latencyMs, error }) => {
    const client = llm || require('../llm-client');
    const model = chosen ? requested : (client.effectiveModel ? client.effectiveModel(requested) : requested);
    calls.push(aiCall({ purpose, model, messages, completion, latencyMs, error }, { llm: client }));
  };
}

/**
 * The question as a standalone English search query: pronouns resolved from
 * the conversation, Sinhala/Tamil translated (the embedding model matches
 * them poorly against English materials). Only used to SEARCH — the answer
 * is still written from the retrieved excerpts, in the teacher's language.
 * Returns null when no rewrite is needed or the model call fails.
 */
async function searchQuery(question, history, { llm, calls } = {}) {
  const turns = cleanHistory(history, question);
  const nonLatin = /[^\u0000-\u024F\s\d\p{P}\p{S}]/u.test(String(question));
  if (!turns.length && !nonLatin) return null;
  const client = llm || require('../llm-client');
  const requested = client.getDefaultModel();
  const model = client.effectiveModel ? client.effectiveModel(requested) : requested;
  let messages;
  const startedAt = Date.now();
  try {
    const transcript = turns.map((m) => `${m.role === 'user' ? 'Teacher' : 'Assistant'}: ${m.content}`).join('\n');
    const provider = client.provider || require('../../config/llm-endpoint').providerOf(process.env);
    messages = [
      { role: 'system', content: 'You turn a teacher\'s latest message into ONE standalone English search query for '
        + 'looking up their course materials. Replace pronouns and references ("it", "that", "the second one") with '
        + 'what they refer to in the conversation. Translate to English; where a word has several possible English '
        + 'meanings in a school context, include the likely ones (e.g. "mascot or pet"). '
        + 'Output only the query, nothing else.' },
      { role: 'user', content: `${transcript ? `Conversation:\n${transcript}\n\n` : ''}Latest message: ${question}` },
    ];
    const request = client.getClient().chat.completions.create({
      model: requested,
      temperature: 0,
      max_tokens: 120,
      // Roar's Qwen model thinks first by default and spends the whole budget on it.
      ...(provider === 'roar' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      messages,
    });
    const completion = await Promise.race([
      request,
      new Promise((_, reject) => setTimeout(() => reject(new Error('rewrite timeout')), REWRITE_TIMEOUT_MS).unref?.()),
    ]);
    if (calls) calls.push(aiCall({ purpose: 'rewrite', model, messages, completion, latencyMs: Date.now() - startedAt }, { llm: client }));
    const text = String(completion?.choices?.[0]?.message?.content || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '').trim().split('\n').filter(Boolean).pop() || '';
    const query = text.replace(/^(query|search query)\s*:\s*/i, '').replace(/^["']|["']$/g, '').trim();
    return query && query.length <= 500 && query.toLowerCase() !== String(question).trim().toLowerCase() ? query : null;
  } catch (error) {
    logToFile('⚠️ Kavi query rewrite failed', { error: error.message });
    if (calls && messages) calls.push(aiCall({ purpose: 'rewrite', model, messages, latencyMs: Date.now() - startedAt, error }, { llm: client }));
    return null;
  }
}

/** Best score per chunk across several searches, highest first. */
function mergeChunks(lists, k) {
  const best = new Map();
  for (const chunk of lists.flat()) {
    const key = `${chunk.versionId}|${chunk.page}|${String(chunk.content || '').slice(0, 200)}`;
    const seen = best.get(key);
    if (!seen || Number(chunk.score) > Number(seen.score)) best.set(key, chunk);
  }
  return [...best.values()].sort((a, b) => Number(b.score) - Number(a.score)).slice(0, k);
}

// "Session 9", "Week 06", "Mission 4", "Stage 2"... Embeddings barely tell numbers apart, so a
// question that names one also searches the documents whose title names the same thing.
const NUMBERED = /\b(session|week|mission|stage|act|lesson|unit|chapter|module|term|grade)s?\s*(?:no\.?\s*|#\s*)?0*(\d{1,3})\b/gi;

/** The numbered items a text names, as "session:9". */
function numberedRefs(text) {
  const refs = new Set();
  for (const m of String(text || '').matchAll(NUMBERED)) refs.add(`${m[1].toLowerCase()}:${Number(m[2])}`);
  return refs;
}

/** Version ids whose title names a numbered item the question names (none when that is every version). */
function titledVersions(versions, texts) {
  const wanted = new Set(texts.flatMap((t) => [...numberedRefs(t)]));
  if (!wanted.size) return [];
  const hits = versions.filter((v) => [...numberedRefs(v.title)].some((r) => wanted.has(r))).map((v) => v.versionId);
  return hits.length < versions.length ? hits : [];
}

/** What this teacher may search: one { tenant, versions } per tenant, none of them empty. */
function sourcesOf(who) {
  return [{ tenant: who.tenant, versions: who.versions }, who.library]
    .filter((s) => s && s.tenant && Array.isArray(s.versions) && s.versions.length);
}

/** Every query against every source, each search limited to that source's tenant and versions (`only`: these ids). */
async function searchAll(sources, queries, { topK: k, threshold, only }, { env }) {
  const searches = sources.flatMap(({ tenant, versions }) => {
    const versionIds = versions.map((v) => v.versionId).filter((id) => !only || only.includes(id));
    return versionIds.length ? queries.map((query) => ({ tenant, versionIds, query, topK: k, threshold })) : [];
  });
  return mergeChunks(await Promise.all(searches.map((s) => kavi.search(s, { env }))), k);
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
    'Keep the answer under 250 words unless the teacher asks for more, and always finish it.',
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
async function contextFor(phone, question, { env = process.env, history, llm } = {}) {
  if (!FEATURE || !isFeatureAvailable(FEATURE, env)) return { active: false };

  const who = await kavi.access(phone, { env });
  if (!who.linked) return { active: false };
  if (who.unavailable) return { active: true, refuse: true, reason: 'unavailable' };
  return ground(who, question, { env, history, llm });
}

/**
 * The portal's admin test chat: an institution's whole published library,
 * with the institution's own strict setting (what its teachers get).
 */
async function contextForTenant(tenant, question, { env = process.env, history, llm } = {}) {
  if (!FEATURE || !isFeatureAvailable(FEATURE, env)) return { active: true, refuse: true, reason: 'unavailable', tenant };
  const who = await kavi.accessTenant(tenant, { env });
  if (!who) return { active: true, refuse: true, reason: 'unavailable', tenant };
  return ground(who, question, { env, history, llm });
}

/** Pre-generation checks, search and context; `calls` = the AI calls made on the way (reported with the audit). */
async function ground(who, question, options) {
  const calls = [];
  const result = await groundChecked(who, question, { ...options, calls });
  return { ...result, calls };
}

async function groundChecked(who, question, { env, forceStrict = false, history, llm, calls }) {
  // The portal's chat model for this institution ({id, provider}), or null: Rumi's own.
  const chatModel = (who.models && who.models.chat && who.models.chat.id) ? who.models.chat : null;
  const base = { active: true, tenant: who.tenant, institution: who.institution, chatModel };
  if (who.active === false) return { ...base, refuse: true, reason: 'suspended' };
  if (who.overQuota) return { ...base, refuse: true, reason: 'overQuota' };

  const strict = forceStrict || (who.grounding ? who.grounding.strict !== false : true);
  const threshold = Number(who.grounding && who.grounding.threshold) || 0;
  const sources = sourcesOf(who);
  const versions = sources.flatMap((s) => s.versions);
  const versionIds = versions.map((v) => v.versionId);
  // Not strict and nothing usable: answer as normal Rumi (noMatch tells the
  // caller why, so it can label the answer "not from your materials").
  const noMatch = { ...base, active: false, noMatch: true, strict: false, versionIds };
  if (!versionIds.length) {
    return strict ? { ...base, refuse: true, reason: 'notInMaterials', versionIds } : noMatch;
  }

  const k = topK(env);
  const rewritten = await searchQuery(question, history, { llm, calls });
  const queries = rewritten ? [question, rewritten] : [question];
  let chunks;
  try {
    chunks = await searchAll(sources, queries, { topK: k, threshold }, { env });
    const titled = titledVersions(versions, queries);
    if (titled.length) {
      // The named documents' best passages go first, even a little under the threshold:
      // their title already says they are what the question is about.
      const own = (await searchAll(sources, queries, { topK: 3, threshold: threshold * 0.8, only: titled }, { env })).filter((c) => Number(c.score) >= threshold * 0.8);
      const ownKeys = new Set(own.map((c) => `${c.versionId}|${String(c.content || '').slice(0, 200)}`));
      const rest = chunks.filter((c) => !ownKeys.has(`${c.versionId}|${String(c.content || '').slice(0, 200)}`));
      chunks = [...own.map((c) => ({ ...c, titled: true })), ...rest].slice(0, Math.max(k, own.length + 2));
    }
  } catch (error) {
    logToFile('⚠️ Kavi search failed', { tenant: who.tenant, error: error.message });
    return { ...base, refuse: true, reason: 'unavailable', versionIds };
  }
  chunks = chunks.filter((c) => c.titled || Number(c.score) >= threshold);
  if (!chunks.length) {
    return strict ? { ...base, refuse: true, reason: 'notInMaterials', versionIds, searchQuery: rewritten } : noMatch;
  }

  const citations = chunks.map((c) => ({ versionId: c.versionId, title: c.title, version: c.version, page: c.page }));
  return {
    ...base,
    refuse: false,
    strict,
    versionIds: [...new Set(chunks.map((c) => c.versionId))],
    citations,
    searchQuery: rewritten,
    context: buildContext(who.institution, chunks, strict),
  };
}

/**
 * The client and model to answer with: the institution's chat model chosen in
 * the Kavi portal, or null (keep Rumi's own) when none is chosen or Rumi's
 * provider cannot call it.
 */
function chatFor(grounding, { llm } = {}) {
  if (!grounding || !grounding.chatModel) return null;
  const client = llm || require('../llm-client');
  return client.resolveChosenModel(grounding.chatModel);
}

/**
 * Audit + usage after a Kavi question was answered or refused, with every AI
 * call behind it (the rewrite from grounding.calls, the answer from `calls`)
 * so the portal can charge it.
 *
 * Teachers' chats are not stored: for WhatsApp and voice the audit carries
 * the outcome, sources and token counts, but no question, reply, prompt or
 * model output. Only the portal's admin test chat (`channel: 'portal'`)
 * sends its text, which the portal keeps as chat history.
 * @param {{calls?: object[], channel?: 'whatsapp'|'voice'|'portal'}} [opts]
 */
function record(phone, grounding, question, answer, { calls = [], channel } = {}) {
  const keepText = channel === 'portal';
  const usage = [...(grounding && grounding.calls ? grounding.calls : []), ...calls]
    .map((c) => (keepText ? c : { ...c, prompt: null, response: null }));
  if (!grounding || !grounding.tenant || !(grounding.active || grounding.noMatch)) return;
  const event = grounding.refuse ? 'refusal' : 'answer';
  kavi.audit({
    tenant: grounding.tenant,
    phone: kavi.normalisePhone(phone) || null,
    event,
    // a non-strict institution's question its materials don't cover: answered as general guidance
    reason: grounding.refuse ? grounding.reason : (grounding.noMatch ? 'general' : undefined),
    versionIds: grounding.noMatch ? [] : (grounding.versionIds || []),
    question: keepText ? String(question || '').slice(0, 4000) : null,
    answer: keepText ? String(answer || '').slice(0, 16000) : null,
    channel: channel || null,
    usage,
  });
  if (!grounding.refuse) kavi.usage(grounding.tenant);
}

module.exports = { contextFor, contextForTenant, record, chatFor, collect, aiCall, buildContext, searchQuery, mergeChunks, scriptLanguage, numberedRefs, titledVersions };
