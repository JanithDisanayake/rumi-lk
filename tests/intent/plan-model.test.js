/**
 * LLM_PLAN_MODEL: another model writes the Sinhala and Tamil plans, and only
 * those. When it fails or writes nothing, the usual model answers.
 */
const path = require('path');

const openaiPath = require.resolve('openai', { paths: [path.resolve(__dirname, '../../bot')] });
const SINHALA = '4 ශ්‍රේණියට භාග ගැන පාඩම් සැලසුමක් හදන්න';
const TAMIL = '4ஆம் வகுப்புக்கு பின்னங்கள் பற்றி பாடத்திட்டம் உருவாக்கவும்';

let saved;
let calls;
let Docs;
let OpenAIService;

function load({ planModel = 'plan-model', reply = () => 'A plan.' } = {}) {
  jest.resetModules();
  process.env.LLM_PROVIDER = 'roar';
  process.env.ROAR_API_KEY = 'roar_live_test_key_000000';
  delete process.env.LLM_MODEL;
  delete process.env.LLM_PLAN_MODEL;
  if (planModel) process.env.LLM_PLAN_MODEL = planModel;
  calls = [];
  jest.doMock(openaiPath, () => function OpenAI() {
    this.chat = { completions: { create: async (params, options) => {
      calls.push({ model: params.model, maxTokens: params.max_tokens, options });
      return { choices: [{ message: { content: reply(params.model) } }] };
    } } };
  });
  jest.doMock('../../bot/shared/config/supabase', () => ({}));
  jest.doMock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn(), LOGS_DIR: '/tmp' }));
  Docs = require('../../bot/shared/services/document-generation.service');
  OpenAIService = require('../../bot/shared/services/openai.service');
  OpenAIService.getConversationHistory = async () => [{ role: 'system', content: '' }];
}

beforeEach(() => { saved = { ...process.env }; });
afterEach(() => { process.env = saved; jest.resetModules(); });

const write = (request, onCompletion) => OpenAIService.getResponseWithFormat(request, 'u1', 'text', 'en', null, null, {
  chat: Docs.planWriter(request), maxTokens: 2000, onCompletion,
});

test.each([['Sinhala', SINHALA], ['Tamil', TAMIL]])('%s plan: written by the plan model', async (_, request) => {
  load();
  expect(await write(request)).toBe('A plan.');
  expect(calls.map((c) => c.model)).toEqual(['plan-model']);
  expect(calls[0].maxTokens).toBe(4000);
  expect(calls[0].options.timeout).toBe(60000);
});

test('other languages, or no plan model set: the usual model', async () => {
  load();
  await write('Make a lesson plan on fractions');
  load({ planModel: null });
  await write(SINHALA);
  expect(calls.map((c) => [c.model, c.maxTokens])).toEqual([['qwen3.8-27b-lk', 2000]]);
  expect(Docs.planWriter('Make a lesson plan on fractions', { LLM_PLAN_MODEL: 'plan-model' })).toBeNull();
});

test.each([
  ['fails', () => { throw new Error('model down'); }],
  ['writes nothing', () => ''],
])('the plan model %s: the usual model answers, and both calls are reported', async (_, broken) => {
  load({ reply: (model) => (model === 'plan-model' ? broken() : 'The usual plan.') });
  const reported = [];
  expect(await write(SINHALA, (r) => reported.push([r.requested, r.chosen]))).toBe('The usual plan.');
  expect(calls.map((c) => c.model)).toEqual(['plan-model', 'qwen3.8-27b-lk']);
  expect(calls[1].maxTokens).toBe(2000);
  expect(reported).toEqual([['plan-model', true], ['gpt-4.1-mini', false]]);
});
