'use strict';
/**
 * Lesson plans and presentations are made as documents by Gamma. Without its
 * key the request can only fail after the teacher was told to wait, so it is
 * answered in the chat instead.
 */
const { FEATURES, isFeatureAvailable } = require('../config/feature-availability');

const FEATURE = FEATURES.find((f) => f.id === 'lesson_plans_gamma');

/** A whole plan in Sinhala or Tamil does not fit the usual 500-token chat reply. */
const IN_CHAT_MAX_TOKENS = 2000;

function canMakeDocuments(env = process.env) {
  return isFeatureAvailable(FEATURE, env);
}

/** Added to the prompt; replaces the "I'm creating it, please wait" wording there. */
function writeInChatNote(type) {
  const what = type === 'presentation' ? 'a slide-by-slide outline' : 'the lesson plan';
  return `DOCUMENTS ARE NOT AVAILABLE HERE. Do not say you are creating or preparing a file, and do not ask the teacher to wait. Write ${what} itself now, in this reply: short (under 250 words) and complete, without tables, in the language of the teacher's message.`;
}

module.exports = { canMakeDocuments, writeInChatNote, IN_CHAT_MAX_TOKENS };
