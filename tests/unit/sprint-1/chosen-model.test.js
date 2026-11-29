/**
 * llm-client.resolveChosenModel — a chat model chosen in the Kavi portal
 * ({id, provider}) is called only where Rumi's provider can reach it.
 */
const path = require('path');

jest.mock('../../../bot/shared/utils/logger', () => ({ logToFile: jest.fn() }));

const llmClientPath = path.resolve(__dirname, '../../../bot/shared/services/llm-client.js');
const openaiPath = require.resolve('openai', { paths: [path.resolve(__dirname, '../../../bot')] });

function load(env) {
  jest.resetModules();
  process.env = { ...process.env, ...env };
  const calls = [];
  jest.doMock(openaiPath, () => {
    function OpenAI(config) {
      this._config = config;
      this.chat = { completions: { create: async (params) => { calls.push(params); return { choices: [] }; } } };
    }
    return OpenAI;
  });
  return { llm: require(llmClientPath), calls };
}

describe('resolveChosenModel', () => {
  let saved;
  beforeEach(() => { saved = { ...process.env }; delete process.env.LLM_MODEL; delete process.env.LLM_BASE_URL; });
  afterEach(() => { process.env = saved; });

  test('nothing chosen: null', () => {
    const { llm } = load({ LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'k' });
    expect(llm.resolveChosenModel(null)).toBeNull();
    expect(llm.resolveChosenModel({ id: '', provider: 'openai' })).toBeNull();
  });

  test('openrouter: prefixes the vendor, keeps an id that already has one, cannot reach roar', async () => {
    const { llm, calls } = load({ LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'k' });
    expect(llm.resolveChosenModel({ id: 'gpt-4o', provider: 'openai' }).model).toBe('openai/gpt-4o');
    expect(llm.resolveChosenModel({ id: 'claude-sonnet-4', provider: 'anthropic' }).model).toBe('anthropic/claude-sonnet-4');
    expect(llm.resolveChosenModel({ id: 'google/gemini-2.5-flash', provider: 'google' }).model).toBe('google/gemini-2.5-flash');
    expect(llm.resolveChosenModel({ id: 'qwen3.8-27b-lk', provider: 'roar' })).toBeNull();
    const { client, model } = llm.resolveChosenModel({ id: 'claude-sonnet-4', provider: 'anthropic' });
    await client.chat.completions.create({ model, messages: [] });
    expect(calls[0].model).toBe('anthropic/claude-sonnet-4');
  });

  test('openai: only OpenAI models, called bare', () => {
    const { llm } = load({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k' });
    expect(llm.resolveChosenModel({ id: 'gpt-4o', provider: 'openai' }).model).toBe('gpt-4o');
    expect(llm.resolveChosenModel({ id: 'openai/gpt-4o-mini', provider: 'openai' }).model).toBe('gpt-4o-mini');
    expect(llm.resolveChosenModel({ id: 'claude-sonnet-4', provider: 'anthropic' })).toBeNull();
  });

  test('roar: a roar model is called as named, not pinned to LLM_MODEL; others are refused', async () => {
    const { llm, calls } = load({ LLM_PROVIDER: 'roar', ROAR_API_KEY: 'roar_live_test_key_000000' });
    const chosen = llm.resolveChosenModel({ id: 'qwen3.8-27b', provider: 'roar' });
    await chosen.client.chat.completions.create({ model: chosen.model, messages: [{ role: 'user', content: 'hi' }], usage: { include: true } });
    expect(calls[0].model).toBe('qwen3.8-27b');
    expect(calls[0]).not.toHaveProperty('usage');
    // the shared client still pins everything else to the deployment's model
    await llm.getClient().chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(calls[1].model).toBe('qwen3.8-27b-lk');
    expect(llm.resolveChosenModel({ id: 'gpt-4o', provider: 'openai' })).toBeNull();
  });
});

describe('effectiveModel (usage reporting)', () => {
  let saved;
  beforeEach(() => { saved = { ...process.env }; delete process.env.LLM_MODEL; });
  afterEach(() => { process.env = saved; });

  test('roar reports the pinned model, whatever the call site named', () => {
    const { llm } = load({ LLM_PROVIDER: 'roar', ROAR_API_KEY: 'roar_live_test_key_000000' });
    expect(llm.effectiveModel('gpt-4.1-mini')).toBe('qwen3.8-27b-lk');
  });
  test('openrouter prefixes bare ids; openai drops the prefix', () => {
    expect(load({ LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'k' }).llm.effectiveModel('gpt-4.1-mini')).toBe('openai/gpt-4.1-mini');
    expect(load({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k' }).llm.effectiveModel('openai/gpt-4o')).toBe('gpt-4o');
  });
});
