/**
 * log-privacy: keys, phone numbers and what people wrote never reach a log.
 * The shapes are the ones seen in a live server log, with made-up values.
 */
const fs = require('fs');
const path = require('path');
const { cleanData, cleanMessage, pinoHooks } = require('../../bot/shared/utils/log-privacy');

const PHONE = '15550100001';
const flat = (v) => JSON.stringify(v);

test('a WhatsApp encryption session leaves nothing but a note', () => {
  const session = {
    correlationId: 'corr-1797323582656-momus052o',
    _chains: { abc: { chainKey: { counter: 7, key: { type: 'Buffer', data: [32, 239, 11] } } } },
    registrationId: 1125730347,
    currentRatchet: { ephemeralKeyPair: { privKey: Buffer.from('secret') }, rootKey: Buffer.from('root') },
    indexInfo: { remoteIdentityKey: Buffer.from('id') },
  };
  expect(cleanData(session)).toEqual({ note: 'encryption session removed', correlationId: 'corr-1797323582656-momus052o' });
  expect(cleanData({ session }).session.note).toBe('encryption session removed');
});

test('keys and raw bytes are removed wherever they sit', () => {
  const out = cleanData({ creds: { me: 1 }, a: { privKey: Buffer.from('x'), rootKey: 'r' }, blob: Buffer.from('12345'), json: { type: 'Buffer', data: [1, 2] }, apiKey: 'k' });
  expect(out).toEqual({ creds: '[removed]', a: { privKey: '[removed]', rootKey: '[removed]' }, blob: '[5 bytes]', json: '[2 bytes]', apiKey: '[removed]' });
  expect(cleanMessage('401 with roar_live_abcdefghijklmnop and Bearer abc.def')).not.toMatch(/abcdef|abc\.def/);
});

test('an incoming message: number masked, text gone, ids kept', () => {
  const out = cleanData({
    messageId: '3EB00598B41C8F5B30071A', from: PHONE, hasText: true, timestamp: 1797323582,
    fullMessage: { from: PHONE, text: { body: 'Hi' } },
  });
  expect(out).toEqual({ messageId: '3EB00598B41C8F5B30071A', from: '•••001', hasText: true, timestamp: 1797323582, fullMessage: '[removed]' });
  expect(cleanMessage(`Message received from ${PHONE}`)).toBe('Message received from •••001');
  expect(cleanMessage(`sent to ${PHONE}:12@s.whatsapp.net, +1 555 010 0001`)).not.toMatch(/5550100|555 010/);
  expect(cleanData({ phone: 15550100001 })).toEqual({ phone: '•••001' });
});

test('what a teacher or Rumi wrote is replaced by its length', () => {
  expect(cleanData({ response: 'A lesson plan', textSample: 'Hi', topic: 'Pinna', message: 'Hello', firstName: 'Ada', language: 'si' }))
    .toEqual({ response: '[13 characters]', textSample: '[2 characters]', topic: '[5 characters]', message: '[5 characters]', firstName: '[removed]', language: 'si' });
  // Under a name nobody listed: other scripts and long text are still caught.
  expect(cleanData({ unlisted: 'පාඩම් සැලසුමක් හදන්න' })).toEqual({ unlisted: '[text]' });
  expect(cleanData({ unlisted: 'x '.repeat(200) })).toEqual({ unlisted: '[400 characters]' });
  expect(cleanMessage('Processing: 4 ශ්‍රේණියට භාග ගැන')).not.toMatch(/\p{Script=Sinhala}/u);
  expect(cleanMessage('⚠️ Baileys: closed ⏭️')).toBe('⚠️ Baileys: closed ⏭️');
  expect(cleanMessage('Processing: 4ஆம் வகுப்புக்கு பின்னங்கள்')).not.toMatch(/\p{Script=Tamil}/u);
});

test('errors stay readable, without the row they repeat', () => {
  const error = Object.assign(new Error('null value in column "content"'), {
    code: '23502', details: `Failing row contains (e92eb237-2995-4d99-81c8-33128eb1976a, assistant, my text, ${PHONE}).`,
  });
  const out = cleanData({ err: error, error: 'S3Client cannot be constructed' });
  expect(out.err).toMatchObject({ code: '23502', message: 'null value in column "content"', details: 'Failing row contains (…).' });
  expect(out.err.stack).toMatch(/log-privacy\.test/);
  expect(out.error).toBe('S3Client cannot be constructed');
  expect(cleanData({ code: '23505', message: 'duplicate key' })).toEqual({ code: '23505', message: 'duplicate key' });
  expect(cleanMessage(`Key (phone)=(${PHONE}) already exists`)).toBe('Key (phone)=(…) already exists');
});

test('ids, times and links keep what support needs', () => {
  const kept = { correlationId: 'corr-1797323582656-momus052o', userId: '79501112-7539-4391-a921-123456789012', durationMs: 13969, intent: 'lesson_plan', version: [2, 3000, 1058448691], at: '2026-12-15T08:33:02.658Z' };
  expect(cleanData(kept)).toEqual(kept);
  expect(cleanMessage('✅ Session 768b1b7b-3c2f-4b4f-905f-123456789012 timed out after 104524.6 minutes')).toContain('768b1b7b-3c2f-4b4f-905f-123456789012');
  expect(cleanMessage('Presigned: https://files.test/a.pdf?X-Amz-Signature=abc')).toBe('Presigned: https://files.test/a.pdf?…');
});

test('never throws, never changes the caller\'s object, and is stable when applied twice', () => {
  const loop = { from: PHONE, text: 'Hi' };
  loop.self = loop;
  const once = cleanData(loop);
  expect(once).toEqual({ from: '•••001', text: '[2 characters]', self: '[…]' });
  expect(cleanData(once)).toEqual(once);
  expect(loop.text).toBe('Hi');
  const hostile = { get boom() { throw new Error('no'); } };
  expect(cleanData(hostile).note).toMatch(/removed/);
  for (const v of [undefined, null, 5, true]) expect(cleanData(v)).toBe(v);
});

test('the pino hook cleans objects, messages and bare errors', () => {
  const lines = [];
  const log = (...args) => pinoHooks.logMethod.call({}, args, (...out) => lines.push(out));
  log({ key: { remoteJid: `${PHONE}@s.whatsapp.net` } }, `failed to decrypt message from ${PHONE}`);
  log(new Error(`no session for ${PHONE}`));
  expect(flat(lines)).not.toContain(PHONE);
  expect(flat(lines)).toMatch(/failed to decrypt message/);
});

test('every logger is connected to it', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '../../bot/shared', p), 'utf8');
  expect(read('utils/structured-logger.js').match(/logger = pino\(\{\s*(?:level: [^\n]*\n\s*(?:transport: \{[\s\S]*?\n {4}\},\s*)?)hooks: pinoHooks/g)).toHaveLength(2);
  expect(read('utils/logger.js')).toMatch(/enrichedData = cleanData\(enrichedData\)/);
  expect(read('services/messaging/baileys-connection.js')).toMatch(/require\('pino'\)\(\{ level, hooks: .*pinoHooks \}\)/);
  expect(read('handlers/text-message.handler.js')).not.toMatch(/logToFile\(`[^`]*\$\{messageBody/);
});
