'use strict';
/**
 * Kavi routes, mounted at /api/kavi.
 *
 * POST /ask — the Kavi portal's test chat. Same retrieval and strict grounding
 * as WhatsApp: with `phone`, exactly what that teacher would get; without it,
 * the institution's whole published library (always strict).
 * Body: { tenant, phone?, question, history?: [{role, content}], language? }
 * Reply: { decision: 'grounded'|'refused'|'normal', reason?, answer, citations }
 * /store/* — the document index in Rumi's own database (services/kavi/kavi-store).
 * The Kavi RAG service writes finished chunks here and searches them; only
 * Rumi holds the database credentials.
 *   POST /store/upsert  { rows: [{ id, collection, content, metadata, embedding, contentHash }] }
 *   POST /store/delete  { tenant, versionId }
 *   POST /store/search  { collection, tenant, versionIds, embedding, k }
 *   GET  /store/stats   → { chunks }
 *   GET  /store/page?collection=&offset=&limit=  → { rows }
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

router.post('/ask', async (req, res) => {
  const { tenant, phone, question, history, language = 'en' } = req.body || {};
  if (!tenant || !question || String(question).length > 2000) {
    return res.status(400).json({ error: 'tenant and question (≤ 2000 chars) are required' });
  }
  try {
    const KbRetrieval = require('../services/kavi/kb-retrieval.service');
    const KaviStrings = require('../services/kavi/kavi-strings');
    const grounding = phone
      ? await KbRetrieval.contextFor(phone, question)
      : await KbRetrieval.contextForTenant(tenant, question);

    if (!grounding.active) {
      return res.json({ decision: 'normal', answer: null, citations: [],
        note: 'This number is not linked to a Kavi institution; on WhatsApp it gets normal Rumi.' });
    }
    if (grounding.refuse) {
      const answer = KaviStrings.t(grounding.reason, language);
      KbRetrieval.record(phone, grounding, question, answer);
      return res.json({ decision: 'refused', reason: grounding.reason, answer, citations: [] });
    }

    const { getClient, getDefaultModel } = require('../services/llm-client');
    const turns = (Array.isArray(history) ? history : []).slice(-6)
      .filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
    const completion = await getClient().chat.completions.create({
      model: getDefaultModel(),
      messages: [
        { role: 'system', content: `You are Rumi, a teaching assistant. Reply in clear, simple ${language === 'en' ? 'English' : 'the teacher\'s language'}.\n\n${grounding.context}` },
        ...turns,
        { role: 'user', content: String(question) },
      ],
      max_tokens: 800,
      temperature: 0.2,
    });
    const answer = completion.choices?.[0]?.message?.content || '';
    KbRetrieval.record(phone, grounding, question, answer);
    return res.json({ decision: 'grounded', answer, citations: grounding.citations });
  } catch (error) {
    logToFile('⚠️ Kavi ask failed', { error: error.message });
    return res.status(502).json({ error: 'Rumi could not answer right now' });
  }
});

module.exports = router;
