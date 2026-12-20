'use strict';
/**
 * Replies that reach the model's length limit. Some models think before they
 * write and the thinking counts towards max_tokens, so a reply can stop in the
 * middle of a sentence or come back blank although the text itself is short.
 */

/** Room for a chat reply of a few hundred words, in any script, plus the thinking. */
const TEXT_REPLY_MAX_TOKENS = 2000;

const SENTENCE_END = /[.!?।۔…]["'”’)\]*_]*(?=\s|$)/g;
const LIST_MARK = /^\s*(?:[-*•]|\d+[.)])\s+/;

const contentOf = (completion) => String(completion?.choices?.[0]?.message?.content || '');
const isBlank = (completion) => !contentOf(completion).replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();

/** The text up to its last full sentence or finished line, without a heading left hanging. */
function endAtSentence(text) {
  const lines = String(text).trimEnd().split('\n');
  const last = lines.pop();
  const mark = (last.match(LIST_MARK) || [''])[0];
  const body = last.slice(mark.length);
  const ends = [...body.matchAll(SENTENCE_END)];
  if (ends.length) {
    const end = ends[ends.length - 1];
    lines.push(mark + body.slice(0, end.index + end[0].length));
  } else {
    while (lines.length && /^$|:[*_]*$|^#+\s/.test(lines[lines.length - 1].trim())) lines.pop();
  }
  const kept = lines.join('\n').trimEnd();
  return kept || `${String(text).trimEnd()}…`;
}

/** The reply's text; one that was cut off ends at its last full sentence. */
function replyText(completion) {
  const text = contentOf(completion);
  return completion?.choices?.[0]?.finish_reason === 'length' && text.trim() ? endAtSentence(text) : text;
}

module.exports = { TEXT_REPLY_MAX_TOKENS, isBlank, endAtSentence, replyText };
