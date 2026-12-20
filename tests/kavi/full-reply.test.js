/**
 * Long answers: the model's thinking counts towards the length limit, so a
 * reply could stop in the middle of a sentence or come back blank.
 */
const path = require('path');
const { endAtSentence, isBlank, replyText, TEXT_REPLY_MAX_TOKENS } = require('../../bot/shared/utils/full-reply');

const openaiPath = require.resolve('openai', { paths: [path.resolve(__dirname, '../../bot')] });
const done = (content, finish_reason = 'stop') => ({ choices: [{ message: { content }, finish_reason }] });

describe('a reply that was cut off ends cleanly', () => {
  test.each([
    ['an unfinished bullet is dropped', '**Momentum:**\n- It depends on mass.\n- Use examples from day-to', '**Momentum:**\n- It depends on mass.'],
    ['a heading with nothing under it goes too', '- State the law.\n\n**Momentum:**\n\n- Define mom', '- State the law.'],
    ['the last full sentence is kept', 'Show the law. Then ask the pup', 'Show the law.'],
    ['a list number is not a sentence end', '1. Cut it out.\n2. Fold the tri', '1. Cut it out.'],
    ['a decimal is not a sentence end', 'It weighs 2.5 kg. Use 3.5 of', 'It weighs 2.5 kg.'],
    ['Sinhala', 'ත්‍රිකෝණය කපන්න. එය නව', 'ත්‍රිකෝණය කපන්න.'],
    ['nothing finished yet', 'Newton said that', 'Newton said that…'],
  ])('%s', (_, cut, expected) => expect(endAtSentence(cut)).toBe(expected));

  test('a finished reply is left alone', () => {
    expect(replyText(done('Source: Science · v1 · p. 68'))).toBe('Source: Science · v1 · p. 68');
    expect(replyText(done('One. Tw', 'length'))).toBe('One.');
  });

  test('thinking alone is a blank reply', () => {
    expect([done(''), done(null), done('<think>hm</think>\n'), done('<think>hm')].every(isBlank)).toBe(true);
    expect(isBlank(done('Yes.'))).toBe(false);
  });
});

describe('chat replies', () => {
  let saved;
  let calls;
  let OpenAIService;
  function load(replies, provider = 'roar') {
    jest.resetModules();
    process.env.LLM_PROVIDER = provider;
    process.env.ROAR_API_KEY = 'roar_live_test_key_000000';
    process.env.OPENAI_API_KEY = 'test';
    delete process.env.LLM_MODEL;
    calls = [];
    jest.doMock(openaiPath, () => function OpenAI() {
      this.chat = { completions: { create: async (params) => { calls.push(params); return replies[calls.length - 1]; } } };
    });
    jest.doMock('../../bot/shared/config/supabase', () => ({}));
    jest.doMock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn(), LOGS_DIR: '/tmp' }));
    OpenAIService = require('../../bot/shared/services/openai.service');
    OpenAIService.getConversationHistory = async () => [{ role: 'system', content: '' }];
  }
  beforeEach(() => { saved = { ...process.env }; });
  afterEach(() => { process.env = saved; jest.resetModules(); });
  const reply = (onCompletion) => OpenAIService.getResponseWithFormat('Newton?', 'u1', 'text', 'en', null, null, { onCompletion });

  test('a text reply has room for the thinking', async () => {
    load([done('F = ma.')]);
    expect(await reply()).toBe('F = ma.');
    expect(calls[0].max_tokens).toBe(TEXT_REPLY_MAX_TOKENS);
  });

  test('a blank reply is asked again without thinking, and both calls are reported', async () => {
    load([done('', 'length'), done('F = ma.')]);
    const seen = jest.fn();
    expect(await reply(seen)).toBe('F = ma.');
    expect(calls.map((c) => c.reasoning_effort)).toEqual([undefined, 'none']);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  test('a model that stays silent gives the error message, never an empty one', async () => {
    load([done(''), done('')]);
    expect(await reply()).toMatch(/Sorry/);
    expect(calls).toHaveLength(2);
  });

  test('other providers are not sent a setting they may refuse', async () => {
    load([done('')], 'openai');
    expect(await reply()).toMatch(/Sorry/);
    expect(calls).toHaveLength(1);
  });
});
