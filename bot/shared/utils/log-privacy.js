'use strict';
/**
 * log-privacy — what may not reach a log, taken out before the line is written.
 *
 * Every line passes through here: logToFile, logEvent, the console override
 * (which also carries what libraries print, such as whole WhatsApp encryption
 * sessions) and the Baileys logger.
 *
 *   keys and tokens            removed
 *   phone numbers              last three digits kept: •••581
 *   what people and Rumi wrote  replaced by its length: [42 characters]
 *   people's names             removed
 *
 * Ids, errors, timings and statuses stay, so a log is still useful for support.
 * Imports nothing and never throws: if a line cannot be cleaned, its data is dropped.
 */

const REMOVED = '[removed]';
const MAX_DEPTH = 6;
const MAX_ITEMS = 100;
/** Longer text under a field not listed below is treated as something written. */
const MAX_PLAIN_TEXT = 300;

/** Field names are compared in lower case without separators: response_json = responseJson. */
const words = (s) => new Set(s.trim().split(/\s+/));

const SECRET_FIELDS = words(`
  privkey privatekey private rootkey chainkey chains currentratchet messagekeys indexinfo
  ephemeralkeypair lastremoteephemeralkey identitykey signedidentitykey signedprekey prekey prekeys
  noisekey pairingephemeralkeypair advsecretkey mediakey messagesecret basekey remoteidentitykey
  creds credentials secret token accesstoken refreshtoken apikey authorization password cookie qr pairingcode
`);
const WRITTEN_FIELDS = words(`
  text body messagebody fullmessage messagetext originalmessage usermessage content caption conversation
  textsample textpreview sample preview snippet raw input output prompt systemprompt query searchquery
  transcript transcription transcripttext transcriptsample transcriptpreview rawtranscript
  response responsetext responsejson responsejsonraw responsedata responsepreview responsesuffix rawflowresponse
  rawenhancedanalysispreview airesponse reply replytext answer answertext studentanswer question questiontext
  topic title keyword word words firstfewwords summary history messages studentlistinput studentlist feedback
`);
const NAME_FIELDS = words(`
  firstname lastname fullname displayname pushname verifiedbizname notify studentname teachername childname parentname
`);
const PHONE_FIELDS = words('phone phonenumber from to jid remotejid remotejidalt participant participantalt recipient sender author lid pn msisdn waid');
/** Diagnostics: long text is expected here and kept, after the checks every text gets. */
const DIAGNOSTIC_FIELDS = words('error err errormessage reason stack hint details detail msg note why');

const fieldName = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

const CREDENTIAL = /\b(?:sk-|roar_live_|xox[baprs]-|sbp_|AIza|eyJ)[A-Za-z0-9._-]{12,}|\bBearer\s+\S+/g;
const URL_QUERY = /(\bhttps?:\/\/[^\s?"']+)\?[^\s"']+/g;
// Postgres repeats the stored values in its error details.
const DB_ROW = /(Failing row contains )\([\s\S]*\)|(Key \([^)]*\)=)\([^)]*\)/g;
// Ids are matched first so that the digits inside them are left alone.
const ID_OR_PHONE = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|corr-\d+-\w+|\+\d[\d\s().-]{7,}\d|(?<![A-Za-z0-9.])\d{9,15}(?![A-Za-z0-9])/gi;
// Sinhala, Tamil, Urdu… Rumi's own log messages are in English, so this is what somebody wrote.
const OTHER_SCRIPT = /(?:(?!\p{Script=Latin})[\p{L}\p{M}][‌‍]*)+(?:[\s\d.,:;!?'"()/-]+(?:(?!\p{Script=Latin})[\p{L}\p{M}][‌‍]*)+)*/gu;

function maskPhone(value) {
  const digits = String(value).replace(/\D/g, '');
  return digits.length < 7 ? String(value) : `•••${digits.slice(-3)}`;
}

/** Any text that is kept: credentials, phone numbers and other people's words taken out. */
function cleanText(value) {
  return String(value)
    .replace(CREDENTIAL, REMOVED)
    .replace(URL_QUERY, '$1?…')
    .replace(DB_ROW, (_, row, key) => `${row || key}(…)`)
    .replace(ID_OR_PHONE, (m) => (/^(corr-|[0-9a-f]{8}-)/i.test(m) ? m : maskPhone(m)))
    .replace(OTHER_SCRIPT, '[text]');
}

const ALREADY_HIDDEN = /^\[(?:\d+ (?:characters|bytes|items)|removed)\]$/;

function hideWritten(value) {
  if (typeof value === 'string') return ALREADY_HIDDEN.test(value) || !value ? value : `[${value.length} characters]`;
  if (Array.isArray(value)) return `[${value.length} items]`;
  return REMOVED;
}

const byteLength = (v) => {
  if (ArrayBuffer.isView(v)) return v.byteLength;
  return v.type === 'Buffer' && Array.isArray(v.data) ? v.data.length : null;
};

const isEncryptionSession = (o) => Boolean(o && typeof o === 'object' && ('_chains' in o || 'currentRatchet' in o));

function cleanValue(key, value, owner, depth, seen) {
  if (value === null || value === undefined || typeof value === 'boolean') return value;
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  const field = fieldName(key);
  if (typeof value === 'number' || typeof value === 'bigint') {
    return PHONE_FIELDS.has(field) ? maskPhone(value) : (typeof value === 'bigint' ? String(value) : value);
  }

  if (SECRET_FIELDS.has(field)) return REMOVED;
  if (NAME_FIELDS.has(field)) return value === '' ? value : REMOVED;
  if (WRITTEN_FIELDS.has(field)) return hideWritten(value);
  // `message` is an error's own text when it sits in an error, and a teacher's otherwise.
  if (field === 'message' && !(owner && (owner instanceof Error || 'code' in owner || 'stack' in owner))) return hideWritten(value);

  if (typeof value === 'string') {
    if (ALREADY_HIDDEN.test(value)) return value;
    if (value.length > MAX_PLAIN_TEXT && !DIAGNOSTIC_FIELDS.has(field) && field !== 'message') return hideWritten(value);
    return cleanText(value);
  }
  return cleanObject(value, depth + 1, seen, key);
}

function cleanObject(value, depth, seen, key = '') {
  const bytes = byteLength(value);
  if (bytes !== null) return `[${bytes} bytes]`;
  if (value instanceof Date) return value;
  if (isEncryptionSession(value)) {
    return { note: 'encryption session removed', ...(value.correlationId ? { correlationId: value.correlationId } : {}) };
  }
  if (depth > MAX_DEPTH || seen.has(value)) return '[…]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((v) => cleanValue(key, v, null, depth, seen));
    if (value instanceof Map || value instanceof Set) return `[${value.size} items]`;
    const out = {};
    // An error's name, message and stack are not enumerable.
    const keys = value instanceof Error ? ['name', 'message', 'stack', ...Object.keys(value)] : Object.keys(value);
    for (const k of keys.slice(0, MAX_ITEMS)) {
      const cleaned = cleanValue(k, value[k], value, depth, seen);
      if (cleaned !== undefined) out[cleanText(k)] = cleaned;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** The data of a log line, as a cleaned copy. */
function cleanData(data) {
  try {
    if (data === null || data === undefined) return data;
    if (typeof data === 'string') return cleanText(data);
    if (typeof data !== 'object') return data;
    return cleanObject(data, 0, new Set());
  } catch {
    return { note: 'log data removed: it could not be cleaned' };
  }
}

/** The message of a log line. */
function cleanMessage(message) {
  try {
    return typeof message === 'string' ? cleanText(message) : message;
  } catch {
    return REMOVED;
  }
}

/** For `pino({ hooks })`: cleans every line of that logger and its children. */
const pinoHooks = {
  logMethod(args, method) {
    const cleaned = args.map((arg) => (arg instanceof Error ? { err: cleanData(arg), msg: cleanMessage(arg.message) } : cleanData(arg)));
    return method.apply(this, cleaned);
  },
};

module.exports = { cleanData, cleanMessage, pinoHooks };
