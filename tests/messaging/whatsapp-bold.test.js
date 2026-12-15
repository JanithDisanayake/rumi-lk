/** LLM replies use Markdown bold; WhatsApp's own bold is a single asterisk. */
const { whatsappBold } = require('../../bot/shared/utils/text-format');

describe('whatsappBold', () => {
  test.each([
    ['- 📋 **Lesson plans** – a topic', '- 📋 *Lesson plans* – a topic'],
    ['**One** and **two**:', '*One* and *two*:'],
    ['***Both***', '*Both*'],
    ['**පාඩම් සැලසුම්** සහ **பாடம்**', '*පාඩම් සැලසුම්* සහ *பாடம்*'],
  ])('%s', (given, sent) => expect(whatsappBold(given)).toBe(sent));

  test.each(['*already bold*', '3 * 4 ** 2', '2**3 and 4**2', '**not closed\nhere**', '', null, undefined])('leaves %p alone', (text) => {
    expect(whatsappBold(text)).toBe(text);
  });

  test('the linked-device driver sends WhatsApp bold', async () => {
    jest.resetModules();
    const sock = { sendMessage: jest.fn().mockResolvedValue({ key: { id: '1' } }) };
    jest.doMock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn() }));
    jest.doMock('../../bot/shared/storage/r2', () => ({ downloadFromR2: jest.fn(), extractKeyFromUrl: jest.fn() }));
    jest.doMock('../../bot/shared/services/messaging/baileys-connection', () => ({ getSocket: jest.fn().mockResolvedValue(sock), isConnected: () => true }));
    const channel = require('../../bot/shared/services/messaging/baileys-channel.service');
    await channel.sendMessage('94770000000', '**Hi**');
    await channel.sendTextReturningId('94770000000', '**Hi**');
    expect(sock.sendMessage.mock.calls.map(([, m]) => m.text)).toEqual(['*Hi*', '*Hi*']);
  });
});
