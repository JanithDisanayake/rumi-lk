'use strict';
/**
 * Kavi routes, mounted at /api/kavi.
 *
 * POST /ask — the Kavi portal's test chat. Same retrieval and strict grounding
 * as WhatsApp: with `phone`, exactly what that teacher would get; without it,
 * the institution's whole published library (always strict).
 * Body: { tenant, phone?, question, history?: [{role, content}], language? }
 * Reply: { decision: 'grounded'|'refused'|'normal', reason?, answer, citations }
 * Requires x-api-key = KAVI_SERVICE_KEY (refused when the key is unset).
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

router.post('/ask', async (req, res) => {
  if (!keyOk(req)) return res.status(401).json({ error: 'unauthorised' });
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
