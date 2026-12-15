/**
 * Chats with disappearing messages wrap every message in ephemeralMessage. The
 * bot used to drop those without a word.
 */
async function receive(message, key = {}) {
  jest.resetModules();
  const logToFile = jest.fn();
  const handlers = {};
  const sock = { ev: { on: (event, fn) => { handlers[event] = fn; } } };
  jest.doMock('../../bot/shared/utils/logger', () => ({ logToFile }));
  jest.doMock('../../bot/shared/storage/r2', () => ({ downloadFromR2: jest.fn(), extractKeyFromUrl: jest.fn() }));
  jest.doMock('../../bot/shared/services/cache/railway-redis.service', () => ({
    set: jest.fn().mockRejectedValue(new Error('off')), get: jest.fn().mockRejectedValue(new Error('off')), delete: jest.fn().mockRejectedValue(new Error('off')),
  }));
  jest.doMock('../../bot/shared/services/messaging/baileys-connection', () => ({
    events: new (require('events'))(), getSocket: jest.fn().mockResolvedValue(sock), isConnected: jest.fn(), authDir: jest.fn(),
  }));
  jest.doMock('../../bot/shared/services/messaging/baileys-channel.service', () => ({ _cacheIncomingMedia: jest.fn() }));
  jest.doMock('../../bot/shared/services/messaging/baileys-lib', () => ({
    loadBaileys: jest.fn().mockResolvedValue({ downloadMediaMessage: jest.fn().mockResolvedValue(Buffer.from('x')) }),
  }));
  const adapter = require('../../bot/shared/services/messaging/inbound/baileys-socket.adapter');
  const dispatch = jest.fn().mockResolvedValue(undefined);
  await adapter.attach(dispatch);
  await handlers['messages.upsert']({
    messages: [{ key: { remoteJid: '15550100001@s.whatsapp.net', id: 'w1', fromMe: false, ...key }, messageTimestamp: 1700000010, message }],
  });
  return {
    got: dispatch.mock.calls.map((c) => c[0].body.entry[0].changes[0].value.messages[0]),
    skipped: logToFile.mock.calls.filter((c) => /message skipped/.test(c[0])).map((c) => c[1]),
  };
}

afterEach(() => jest.resetModules());

const text = { extendedTextMessage: { text: 'පාඩම් සැලසුමක් හදන්න' } };

test.each([
  ['disappearing message', { ephemeralMessage: { message: text } }],
  ['with device info beside it', { messageContextInfo: {}, ephemeralMessage: { message: text } }],
  ['wrapped twice', { ephemeralMessage: { message: { viewOnceMessageV2: { message: text } } } }],
  ['not wrapped', text],
])('%s is answered', async (_, message) => {
  const { got, skipped } = await receive(message);
  expect(got).toEqual([expect.objectContaining({ type: 'text', text: { body: text.extendedTextMessage.text } })]);
  expect(skipped).toEqual([]);
});

test('a disappearing photo and a document with a caption get through', async () => {
  expect((await receive({ ephemeralMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } } })).got[0].type).toBe('image');
  expect((await receive({ documentWithCaptionMessage: { message: { documentMessage: { mimetype: 'application/pdf' } } } })).got[0].type).toBe('document');
});

test('a dropped private message is logged by type only', async () => {
  const { got, skipped } = await receive({ pollCreationMessage: { name: 'secret text' } });
  expect(got).toEqual([]);
  expect(skipped).toEqual([{ types: ['pollCreationMessage'], undecrypted: false }]);
  expect((await receive(null)).skipped).toEqual([{ types: [], undecrypted: true }]);
});

test('our own messages, groups and protocol traffic are dropped quietly', async () => {
  for (const r of [
    await receive({ ephemeralMessage: { message: text } }, { fromMe: true }),
    await receive(text, { remoteJid: '1@g.us' }),
    await receive({ protocolMessage: { type: 3 } }),
  ]) expect(r).toEqual({ got: [], skipped: [] });
});
