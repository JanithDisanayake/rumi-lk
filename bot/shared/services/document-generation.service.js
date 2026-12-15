'use strict';
/**
 * Lesson plans and presentations are made as documents by Gamma. Without its
 * key the request can only fail after the teacher was told to wait, so it is
 * answered in the chat instead.
 */
const { FEATURES, isFeatureAvailable } = require('../config/feature-availability');
const { scriptLanguage } = require('./kavi/kb-retrieval.service');

const FEATURE = FEATURES.find((f) => f.id === 'lesson_plans_gamma');

/** A whole plan in Sinhala or Tamil does not fit the usual 500-token chat reply. */
const IN_CHAT_MAX_TOKENS = 2000;

function canMakeDocuments(env = process.env) {
  return isFeatureAvailable(FEATURE, env);
}

/**
 * Written plans use textbook language. The chat prompts ask for spoken Tamil with
 * English mixed in, and have nothing for Sinhala, so a plan needs its own rules.
 * The word lists hold words the model was seen getting wrong.
 */
const SCHOOL_LANGUAGE = {
  si: `WORDING OF THIS DOCUMENT (overrides every style rule above):
- Write clear, standard written Sinhala, as in Sri Lankan school textbooks and teacher guides. Address the teacher politely (කරන්න, පෙන්වන්න).
- Write in Sinhala script only. No English words, except that the topic's English name may follow once in brackets. Never mix two scripts in one word: පීසා, not පizza.
- Classroom words: objective = අරමුණ, step = පියවර, activity = ක්‍රියාකාරකම, assessment = ඇගයීම, materials = අවශ්‍ය ද්‍රව්‍ය, pupils = සිසුන්, blackboard = කළුලෑල්ල (never පොලොව, which means the ground), paper = කඩදාසි, cut = කපන්න, fold = නවන්න, colour in = පාට කරන්න.`,
  ta: `WORDING OF THIS DOCUMENT (overrides every style rule above, including spoken Tamil and English mixing):
- Write clear, standard written Tamil, as in Sri Lankan school textbooks and teacher guides. Address the teacher politely (செய்யுங்கள், காட்டுங்கள்), never with spoken forms such as பண்ணு, என்னு or தருறேன்.
- Write in Tamil script only. No English words, except that the topic's English name may follow once in brackets. Never join English words to Tamil endings: காட்டுங்கள், not show-செய்.
- Classroom words: objective = நோக்கம், step = படி, activity = செயற்பாடு, assessment = மதிப்பீடு, materials = தேவையான பொருட்கள், pupils = மாணவர்கள், blackboard = கரும்பலகை, group = குழு, paper = தாள், cut = வெட்டுங்கள் (never கட்டு, which means tie), fold = மடியுங்கள், colour in = வண்ணம் தீட்டுங்கள்.`,
};

/**
 * Added to the prompt; replaces the "I'm creating it, please wait" wording there.
 * @param {string} type - 'lesson_plan' or 'presentation'
 * @param {string} [request] - The teacher's message; its script decides the wording rules
 */
function writeInChatNote(type, request) {
  const what = type === 'presentation' ? 'a slide-by-slide outline' : 'the lesson plan';
  const note = `DOCUMENTS ARE NOT AVAILABLE HERE. Do not say you are creating or preparing a file, and do not ask the teacher to wait. Write ${what} itself now, in this reply: short (under 250 words) and complete, without tables, in the language of the teacher's message.`;
  return [note, SCHOOL_LANGUAGE[scriptLanguage(request)]].filter(Boolean).join('\n\n');
}

/** Room for a plan when the model's thinking counts towards the limit. */
const PLAN_MODEL_MAX_TOKENS = 4000;

/**
 * The model that writes Sinhala and Tamil plans (LLM_PLAN_MODEL), or null to use
 * the usual one: not set, another language, or not reachable on this provider.
 * If it fails, the usual model writes the plan.
 * @param {string} request - The teacher's message
 * @returns {{client: object, model: string, fallback: true, maxTokens: number}|null}
 */
function planWriter(request, env = process.env) {
  const id = String(env.LLM_PLAN_MODEL || '').trim();
  if (!id || !SCHOOL_LANGUAGE[scriptLanguage(request)]) return null;
  const llm = require('./llm-client');
  const resolved = llm.resolveChosenModel({ id, provider: llm.getProviderInfo().provider === 'roar' ? 'roar' : '' });
  return resolved && { ...resolved, fallback: true, maxTokens: PLAN_MODEL_MAX_TOKENS };
}

module.exports = { canMakeDocuments, writeInChatNote, planWriter, IN_CHAT_MAX_TOKENS };
