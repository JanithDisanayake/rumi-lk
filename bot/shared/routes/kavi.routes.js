'use strict';
/**
 * Kavi routes, mounted at /api/kavi.
 *
 * POST /ask — the Kavi portal's test chat. Same retrieval and grounding as
 * WhatsApp: with `phone`, exactly what that teacher would get; without it,
 * the institution's whole published library, with its own strict setting.
 * Body: { tenant, phone?, question, history?: [{role, content}], language? }
 * Reply: { decision: 'grounded'|'refused'|'general'|'normal', reason?, answer,
 *          citations, language, searchQuery?, model? }
 *   model = the chat model that answered: the institution's choice from the
 *           portal (access `models.chat`) when Rumi's provider can call it.
 *   general = strict off and the materials don't cover it: a normal answer,
 *             marked as not from the materials. normal = number not linked.
 * /store/* — the document index in Rumi's own database (services/kavi/kavi-store).
 * The Kavi RAG service writes finished chunks here and searches them; only
 * Rumi holds the database credentials.
 *   POST /store/upsert  { rows: [{ id, collection, content, metadata, embedding, contentHash }] }
 *   POST /store/delete  { tenant, versionId }
 *   POST /store/search  { collection, tenant, versionIds, embedding, k }
 *   GET  /store/stats   → { chunks }
 *   GET  /store/page?collection=&offset=&limit=  → { rows }
 * /whatsapp — the linked-device (WhatsApp Web) connection, for the portal's Settings
 * page. For testing: real deployments use the WhatsApp Cloud API, where this is `off`.
 *   GET  /whatsapp        → { status, updatedAt, canReset, qrSvg } (qrSvg only while waiting for a scan)
 *   POST /whatsapp/reset  → forget a session WhatsApp has ended, and offer a new code
 *
 * Everything requires x-api-key = KAVI_SERVICE_KEY (refused when the key is unset).
 * Mounted before the app's global JSON parser: chunk batches carry embeddings,
 * so this router parses its own bodies with a larger limit.
 */

const crypto = require('crypto');
const express = require('express');
const { logToFile } = require('../utils/logger');

function keyOk(req) {
  const expected = String(process.env.KAVI_SERVICE_KEY || '');
  const given = String(req.get('x-api-key') || '');
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const router = express.Router();
router.use(express.json({ limit: '10mb' }));
router.use((req, res, next) => (keyOk(req) ? next() : res.status(401).json({ error: 'unauthorised' })));

function store() {
  return require('../services/kavi/kavi-store.service');
}
function fail(res, error) {
  logToFile('⚠️ Kavi store call failed', { error: error.message });
  const bad = /must be|needs|invalid/.test(error.message);
  return res.status(bad ? 400 : 502).json({ error: bad ? error.message : 'store unavailable' });
}

router.post('/store/upsert', async (req, res) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : null;
  if (!rows || rows.length > 500) return res.status(400).json({ error: 'rows (≤ 500) required' });
  try { return res.json({ written: await store().upsert(rows) }); } catch (e) { return fail(res, e); }
});
router.post('/store/delete', async (req, res) => {
  const { tenant, versionId } = req.body || {};
  try { return res.json({ removed: await store().deleteVersion(tenant, versionId) }); } catch (e) { return fail(res, e); }
});
router.post('/store/search', async (req, res) => {
  try { return res.json({ rows: await store().search(req.body || {}) }); } catch (e) { return fail(res, e); }
});
router.get('/store/stats', async (req, res) => {
  try { return res.json({ chunks: await store().count() }); } catch (e) { return fail(res, e); }
});
router.get('/store/page', async (req, res) => {
  try { return res.json({ rows: await store().page(req.query || {}) }); } catch (e) { return fail(res, e); }
});

function linkedDevice() {
  const { resolveChannelDriver } = require('../config/feature-availability');
  return resolveChannelDriver() === 'baileys' ? require('../services/messaging/baileys-connection') : null;
}
// Only a session that is already dead: a reset must never cut off a working number.
const canReset = (state) => state.store !== 'file' && ['invalidated', 'logged_out'].includes(state.status);

router.get('/whatsapp', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const connection = linkedDevice();
  if (!connection) return res.json({ status: 'off', updatedAt: null, canReset: false, qrSvg: null });
  try {
    const state = connection.getPairingState();
    const qrSvg = state.status === 'waiting_for_scan' && state.qr
      ? require('../services/messaging/pairing-routes').qrToSvg(state.qr) : null;
    return res.json({ status: state.status, updatedAt: state.updatedAt, canReset: canReset(state), qrSvg });
  } catch (error) {
    logToFile('⚠️ WhatsApp pairing state failed', { error: error.message });
    return res.status(500).json({ error: 'the QR code could not be drawn' });
  }
});
router.post('/whatsapp/reset', async (req, res) => {
  const connection = linkedDevice();
  if (!connection || !canReset(connection.getPairingState())) {
    return res.status(409).json({ error: 'there is no ended WhatsApp session to reset' });
  }
  try {
    await connection.resetSession();
    return res.json({ ok: true });
  } catch (error) {
    logToFile('⚠️ WhatsApp session reset failed', { error: error.message });
    return res.status(502).json({ error: 'the old session could not be removed' });
  }
});

const LANGUAGE_NAMES = { en: 'English', si: 'Sinhala', ta: 'Tamil', ur: 'Urdu' };

router.post('/ask', async (req, res) => {
  const { tenant, phone, question, history } = req.body || {};
  if (!tenant || !question || String(question).length > 2000) {
    return res.status(400).json({ error: 'tenant and question (≤ 2000 chars) are required' });
  }
  try {
    const KbRetrieval = require('../services/kavi/kb-retrieval.service');
    const KaviStrings = require('../services/kavi/kavi-strings');
    // The question's own script wins (a Sinhala question gets a Sinhala reply).
    const language = KbRetrieval.scriptLanguage(question) || String(req.body.language || 'en').split(/[-_]/)[0];
    const turns = (Array.isArray(history) ? history : []).slice(-6)
      .filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
    const grounding = phone
      ? await KbRetrieval.contextFor(phone, question, { history: turns })
      : await KbRetrieval.contextForTenant(tenant, question, { history: turns });

    if (!grounding.active && !grounding.noMatch) {
      return res.json({ decision: 'normal', answer: null, citations: [], language,
        note: 'This number is not linked to a Kavi institution; on WhatsApp it gets normal Rumi.' });
    }
    if (grounding.refuse) {
      const answer = KaviStrings.t(grounding.reason, language);
      KbRetrieval.record(phone, grounding, question, answer, { channel: 'portal' });
      return res.json({ decision: 'refused', reason: grounding.reason, answer, citations: [], language,
        searchQuery: grounding.searchQuery || null });
    }

    const { getClient, getDefaultModel, effectiveModel, withoutThinking } = require('../services/llm-client');
    const { TEXT_REPLY_MAX_TOKENS, isBlank, replyText } = require('../utils/full-reply');
    const chosen = KbRetrieval.chatFor(grounding);
    const languageName = LANGUAGE_NAMES[language] || "the teacher's language";
    const system = grounding.noMatch
      ? `You are Rumi, a teaching assistant for teachers. Reply in clear, simple ${languageName}.`
      : `You are Rumi, a teaching assistant. Reply in clear, simple ${languageName}.\n\n${grounding.context}`;
    const requested = chosen ? chosen.model : getDefaultModel();
    const messages = [{ role: 'system', content: system }, ...turns, { role: 'user', content: String(question) }];
    const calls = [];
    const onCompletion = KbRetrieval.collect(calls);
    const write = async (extra) => {
      const startedAt = Date.now();
      const completion = await (chosen ? chosen.client : getClient()).chat.completions.create({
        model: requested, messages, max_tokens: TEXT_REPLY_MAX_TOKENS, temperature: 0.2, ...extra,
      });
      onCompletion({ requested, chosen: Boolean(chosen), messages, completion, latencyMs: Date.now() - startedAt });
      return completion;
    };
    let completion = await write();
    if (isBlank(completion)) {
      // The thinking used up the whole limit: ask once more without it.
      const direct = withoutThinking(chosen ? requested : effectiveModel(requested));
      if (direct) completion = await write(direct);
      if (isBlank(completion)) throw new Error('the model wrote nothing');
    }
    let answer = replyText(completion).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (grounding.noMatch) answer = `${answer}\n\n${KaviStrings.t('generalNote', language)}`;
    KbRetrieval.record(phone, grounding, question, answer, { calls, channel: 'portal' });
    return res.json({
      decision: grounding.noMatch ? 'general' : 'grounded',
      answer,
      citations: grounding.noMatch ? [] : grounding.citations,
      language,
      searchQuery: grounding.searchQuery || null,
      model: calls[0] ? calls[0].model : requested,
    });
  } catch (error) {
    logToFile('⚠️ Kavi ask failed', { error: error.message });
    return res.status(502).json({ error: 'Rumi could not answer right now' });
  }
});

module.exports = router;
