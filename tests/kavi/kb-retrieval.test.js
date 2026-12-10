/**
 * Kavi grounding: who gets grounded answers, when Rumi refuses, and what is
 * sent to the portal and the RAG service.
 */

jest.mock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn() }));

const kavi = require('../../bot/shared/services/kavi/kavi-client.service');
const { contextFor, contextForTenant, record, buildContext, searchQuery, mergeChunks, scriptLanguage, numberedRefs, titledVersions } = require('../../bot/shared/services/kavi/kb-retrieval.service');
const { t } = require('../../bot/shared/services/kavi/kavi-strings');

const ENV = {
  KAVI_ADMIN_URL: 'http://portal.test/',
  KAVI_SERVICE_KEY: 'k3y',
  KAVI_RAG_URL: 'http://rag.test',
};

const ACCESS = {
  tenant: 'esoft-demo',
  institution: 'ESOFT Demo',
  active: true,
  overQuota: false,
  grounding: { strict: true, threshold: 0.5 },
  versions: [{ versionId: 101, title: 'Science', version: 2 }],
};

const CHUNK = { content: 'Kiri the gecko is the plants mascot.', title: 'Science', version: 2, versionId: '101', page: 3, chapter: 'Chapter 1 Plants', score: 0.71 };

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** Route fetch by URL; records every call. */
function mockFetch({ access = reply(200, ACCESS), search = reply(200, { chunks: [CHUNK] }) } = {}) {
  const calls = [];
  global.fetch = jest.fn(async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    if (String(url).includes('/api/rumi/access/')) {
      if (access instanceof Error) throw access;
      return access;
    }
    if (String(url).endsWith('/search')) {
      if (search instanceof Error) throw search;
      return search;
    }
    return reply(200, { ok: true });
  });
  return calls;
}

beforeEach(() => kavi._reset());
afterAll(() => { delete global.fetch; });

describe('contextFor', () => {
  it('does nothing when the feature is not configured', async () => {
    const calls = mockFetch();
    expect(await contextFor('94770000000', 'q', { env: {} })).toEqual({ active: false });
    expect(calls).toHaveLength(0);
  });

  it('leaves numbers that are not linked to normal Rumi', async () => {
    mockFetch({ access: reply(404, { error: 'unknown teacher' }) });
    expect(await contextFor('94770000000', 'q', { env: ENV })).toEqual({ active: false });
  });

  it('grounds a linked teacher in their allowed versions, with citations', async () => {
    const calls = mockFetch();
    const g = await contextFor('+94 77 000 0000', 'Who is the plants mascot?', { env: ENV });

    expect(g).toMatchObject({ active: true, refuse: false, tenant: 'esoft-demo', versionIds: ['101'] });
    expect(g.context).toContain('Science · v2 · p. 3');
    expect(g.context).toContain('Kiri the gecko');
    expect(g.context).toMatch(/ONLY from these excerpts/);

    const [accessCall, searchCall] = calls;
    expect(accessCall.url).toBe('http://portal.test/api/rumi/access/94770000000');
    expect(accessCall.opts.headers['x-api-key']).toBe('k3y');
    expect(searchCall.url).toBe('http://rag.test/search');
    expect(JSON.parse(searchCall.opts.body)).toEqual({
      tenant: 'esoft-demo', versionIds: [101], query: 'Who is the plants mascot?', topK: 5, threshold: 0.5,
    });
  });

  it('refuses in strict mode when nothing clears the threshold', async () => {
    mockFetch({ search: reply(200, { chunks: [{ ...CHUNK, score: 0.2 }] }) });
    expect(await contextFor('94770000000', 'cricket?', { env: ENV }))
      .toMatchObject({ active: true, refuse: true, reason: 'notInMaterials' });
  });

  it('answers normally when not strict and nothing matches', async () => {
    mockFetch({
      access: reply(200, { ...ACCESS, grounding: { strict: false, threshold: 0.5 } }),
      search: reply(200, { chunks: [] }),
    });
    expect(await contextFor('94770000000', 'cricket?', { env: ENV }))
      .toMatchObject({ active: false, noMatch: true, tenant: 'esoft-demo', strict: false });
  });

  it('refuses without searching when the teacher can read no versions (strict)', async () => {
    const calls = mockFetch({ access: reply(200, { ...ACCESS, versions: [] }) });
    expect(await contextFor('94770000000', 'q', { env: ENV })).toMatchObject({ refuse: true, reason: 'notInMaterials' });
    expect(calls.some((c) => c.url.endsWith('/search'))).toBe(false);
  });

  it('applies the pre-generation checks: suspended and over quota', async () => {
    mockFetch({ access: reply(200, { ...ACCESS, active: false }) });
    expect(await contextFor('94770000001', 'q', { env: ENV })).toMatchObject({ refuse: true, reason: 'suspended' });
    mockFetch({ access: reply(200, { ...ACCESS, overQuota: true }) });
    expect(await contextFor('94770000002', 'q', { env: ENV })).toMatchObject({ refuse: true, reason: 'overQuota' });
  });

  it('fails closed for a known Kavi teacher when the portal is unreachable', async () => {
    mockFetch();
    await kavi.access('94770000000', { env: ENV, now: 0 }); // seen linked once
    mockFetch({ access: new Error('ECONNREFUSED') });
    // after the cache expires, the portal is down: refuse, don't answer ungrounded
    expect(await kavi.access('94770000000', { env: ENV, now: kavi.CACHE_MS + 1 }))
      .toEqual({ linked: true, unavailable: true });
  });

  it('keeps normal Rumi when the portal errors for a number not seen linked', async () => {
    mockFetch();
    await kavi.access('94770000000', { env: ENV, now: 0 });
    kavi._reset();
    mockFetch({ access: reply(500, {}) });
    // reset forgot the "seen linked" mark too, so this number now looks new
    expect(await contextFor('94770000000', 'q', { env: ENV })).toEqual({ active: false });
  });

  it('treats an unreachable portal as not linked for a number never seen', async () => {
    mockFetch({ access: new Error('ECONNREFUSED') });
    expect(await contextFor('94779999999', 'q', { env: ENV })).toEqual({ active: false });
  });

  it('refuses when the RAG service fails for a linked teacher', async () => {
    mockFetch({ search: new Error('timeout') });
    expect(await contextFor('94770000000', 'q', { env: ENV })).toMatchObject({ refuse: true, reason: 'unavailable' });
  });

  it('caches access for 60 seconds', async () => {
    const calls = mockFetch();
    await kavi.access('94770000000', { env: ENV, now: 1000 });
    await kavi.access('94770000000', { env: ENV, now: 1000 + kavi.CACHE_MS - 1 });
    expect(calls.filter((c) => c.url.includes('/access/'))).toHaveLength(1);
    await kavi.access('94770000000', { env: ENV, now: 1000 + kavi.CACHE_MS + 1 });
    expect(calls.filter((c) => c.url.includes('/access/'))).toHaveLength(2);
  });
});

describe('record', () => {
  it('audits answers and counts usage; audits refusals without usage', async () => {
    const calls = mockFetch();
    record('+94770000000', { active: true, refuse: false, tenant: 'esoft-demo', versionIds: ['101'] }, 'q', 'a', );
    record('94770000000', { active: true, refuse: true, reason: 'notInMaterials', tenant: 'esoft-demo' }, 'q2', 'no');
    record('94770000000', { active: false }, 'q3', 'x');
    await new Promise((r) => setImmediate(r));
    const posts = calls.map((c) => [c.url, c.opts.body && JSON.parse(c.opts.body)]);
    expect(posts).toEqual([
      [expect.stringContaining('/api/rumi/audit'), expect.objectContaining({ event: 'answer', phone: '94770000000', versionIds: ['101'], question: null })],
      [expect.stringContaining('/api/rumi/usage'), { tenant: 'esoft-demo', count: 1 }],
      [expect.stringContaining('/api/rumi/audit'), expect.objectContaining({ event: 'refusal', reason: 'notInMaterials' })],
    ]);
  });
});

describe('strings and context', () => {
  it('has the refusal in Sinhala and Tamil and falls back to English', () => {
    expect(t('notInMaterials', 'si')).toMatch(/[඀-෿]/);
    expect(t('notInMaterials', 'ta-LK')).toMatch(/[஀-௿]/);
    expect(t('notInMaterials', 'fr')).toBe(t('notInMaterials', 'en'));
  });

  it('labels each excerpt with title, version and page', () => {
    const block = buildContext('ESOFT', [CHUNK, { ...CHUNK, page: null, version: null }], false);
    expect(block).toContain('[1] Science · v2 · p. 3 — Chapter 1 Plants');
    expect(block).toContain('[2] Science — Chapter 1 Plants');
    expect(block).toMatch(/general guidance/);
  });
});

/** An llm-client stand-in returning `text` (or throwing). */
function fakeLlm(text) {
  const create = jest.fn(async () => {
    if (text instanceof Error) throw text;
    return { choices: [{ message: { content: text } }] };
  });
  return { create, provider: 'roar', getDefaultModel: () => 'm', getClient: () => ({ chat: { completions: { create } } }) };
}

describe('search query rewrite', () => {
  const HISTORY = [
    { role: 'system', content: 'You are Rumi' },
    { role: 'user', content: 'Who is the plants mascot?' },
    { role: 'assistant', content: 'Kiri, a gecko.' },
  ];

  it('skips the model for a first English question', async () => {
    const llm = fakeLlm('x');
    expect(await searchQuery('Who is the plants mascot?', [], { llm })).toBeNull();
    expect(llm.create).not.toHaveBeenCalled();
  });

  it('resolves a follow-up from the conversation, ignoring the system prompt', async () => {
    const llm = fakeLlm('<think>hmm</think>\nWhat colour is Kiri the gecko mascot?');
    expect(await searchQuery('What colour is it?', HISTORY, { llm })).toBe('What colour is Kiri the gecko mascot?');
    const sent = llm.create.mock.calls[0][0].messages[1].content;
    expect(sent).toContain('Teacher: Who is the plants mascot?');
    expect(sent).not.toContain('You are Rumi');
    expect(llm.create.mock.calls[0][0].chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('translates a Sinhala question even with no history, and survives a model failure', async () => {
    expect(await searchQuery('ශාක ඒකකයේ සුරතලා කවුද?', [], { llm: fakeLlm('Who is the plants unit mascot?') }))
      .toBe('Who is the plants unit mascot?');
    expect(await searchQuery('ශාක ඒකකයේ සුරතලා කවුද?', [], { llm: fakeLlm(new Error('down')) })).toBeNull();
  });

  it('searches both the question and the rewrite and keeps the best score per chunk', async () => {
    const calls = mockFetch({ search: reply(200, { chunks: [CHUNK] }) });
    const g = await contextFor('94770000000', 'What colour is it?', { env: ENV, history: HISTORY, llm: fakeLlm('Kiri gecko colour') });
    expect(g).toMatchObject({ refuse: false, searchQuery: 'Kiri gecko colour' });
    const queries = calls.filter((c) => c.url.endsWith('/search')).map((c) => JSON.parse(c.opts.body).query);
    expect(queries).toEqual(['What colour is it?', 'Kiri gecko colour']);
    expect(mergeChunks([[CHUNK], [{ ...CHUNK, score: 0.9 }], [{ ...CHUNK, page: 4, score: 0.6 }]], 5).map((c) => c.score))
      .toEqual([0.9, 0.6]);
  });

  it('detects Sinhala and Tamil script', () => {
    expect(scriptLanguage('ශාක ඒකකය')).toBe('si');
    expect(scriptLanguage('தாவர அலகு')).toBe('ta');
    expect(scriptLanguage('plants')).toBeNull();
  });
});

describe('contextForTenant (portal test chat)', () => {
  it("follows the institution's strict setting", async () => {
    mockFetch({
      access: reply(200, { ...ACCESS, grounding: { strict: false, threshold: 0.5 } }),
      search: reply(200, { chunks: [] }),
    });
    expect(await contextForTenant('esoft-demo', 'cricket?', { env: ENV })).toMatchObject({ noMatch: true, strict: false });
    mockFetch({ search: reply(200, { chunks: [] }) });
    expect(await contextForTenant('esoft-demo', 'cricket?', { env: ENV })).toMatchObject({ refuse: true, reason: 'notInMaterials' });
  });

  it('audits a general answer without counting versions', async () => {
    const calls = mockFetch();
    record(null, { active: false, noMatch: true, tenant: 'esoft-demo', versionIds: ['101'] }, 'q', 'a');
    await new Promise((r) => setImmediate(r));
    const audit = calls.find((c) => c.url.includes('/api/rumi/audit'));
    expect(JSON.parse(audit.opts.body)).toMatchObject({ event: 'answer', reason: 'general', versionIds: [] });
  });
});

describe('numbered references (Session 9, Week 06...)', () => {
  const VERSIONS = [
    { versionId: 1, title: 'Session 8 - Three seats to Jezero' },
    { versionId: 2, title: 'Session 9 - 100 tickets to Mars' },
    { versionId: 3, title: 'MeuLabs teaching deck - Week 09 - Animation' },
    { versionId: 4, title: 'Course overview' },
  ];

  it('reads numbered items, ignoring leading zeros', () => {
    expect([...numberedRefs('What do I use for Session 9 and week 09? Mission #4, sessions 12')])
      .toEqual(['session:9', 'week:9', 'mission:4', 'session:12']);
    expect(numberedRefs('a session about 9 rockets').size).toBe(0);
  });

  it('picks only the documents whose title names the same item', () => {
    expect(titledVersions(VERSIONS, ['Which worksheet for Session 9?'])).toEqual([2]);
    expect(titledVersions(VERSIONS, ['the Week 9 deck'])).toEqual([3]);
    expect(titledVersions(VERSIONS, ['What is a rover?'])).toEqual([]);
  });

  it('puts the named document first, even a little under the threshold', async () => {
    const session8 = { ...CHUNK, content: 'Session 8 crew selection', versionId: '1', title: VERSIONS[0].title, score: 0.62 };
    const session9 = { ...CHUNK, content: 'Session 9 uses the Week 09 deck', versionId: '2', title: VERSIONS[1].title, score: 0.44 };
    const calls = [];
    global.fetch = jest.fn(async (url, opts = {}) => {
      calls.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null });
      if (String(url).includes('/api/rumi/access/')) return reply(200, { ...ACCESS, versions: VERSIONS });
      if (String(url).endsWith('/search')) {
        const only9 = JSON.parse(opts.body).versionIds.length === 1;
        return reply(200, { chunks: only9 ? [session9] : [session8] });
      }
      return reply(200, { ok: true });
    });
    const g = await contextFor('94770000000', 'Which worksheet do I use for Session 9?', { env: ENV });
    expect(g.refuse).toBe(false);
    expect(g.citations.map((c) => c.title)).toEqual([VERSIONS[1].title, VERSIONS[0].title]);
    const searches = calls.filter((c) => c.url.endsWith('/search')).map((c) => c.body.versionIds);
    expect(searches).toContainEqual([2]);
  });

  it('does not let a named document through far under the threshold', async () => {
    const weak = { ...CHUNK, versionId: '2', title: VERSIONS[1].title, score: 0.2 };
    mockFetch({ access: reply(200, { ...ACCESS, versions: VERSIONS }), search: reply(200, { chunks: [weak] }) });
    const g = await contextFor('94770000000', 'Session 9: who won the World Cup?', { env: ENV });
    expect(g).toMatchObject({ refuse: true, reason: 'notInMaterials' });
  });
});

describe("the institution's chat model (portal models.chat)", () => {
  const { chatFor } = require('../../bot/shared/services/kavi/kb-retrieval.service');

  it('carries the chosen chat model on a grounded result, and none when the portal sends none', async () => {
    mockFetch({ access: reply(200, { ...ACCESS, models: { chat: { id: 'gpt-4o', provider: 'openai' }, embedding: null, source: 'institution' } }) });
    const g = await contextFor('94770000001', 'What is the mascot?', { env: ENV });
    expect(g.refuse).toBe(false);
    expect(g.chatModel).toEqual({ id: 'gpt-4o', provider: 'openai' });

    kavi._reset();
    mockFetch({ access: reply(200, { ...ACCESS, models: { chat: null, embedding: null, source: 'rumi' } }) });
    expect((await contextFor('94770000002', 'What is the mascot?', { env: ENV })).chatModel).toBeNull();
  });

  it('carries it on a non-strict general answer too', async () => {
    mockFetch({
      access: reply(200, { ...ACCESS, grounding: { strict: false, threshold: 0.5 }, models: { chat: { id: 'gpt-4o', provider: 'openai' }, source: 'default' } }),
      search: reply(200, { chunks: [] }),
    });
    const g = await contextFor('94770000003', 'Unrelated question', { env: ENV });
    expect(g.noMatch).toBe(true);
    expect(g.chatModel).toEqual({ id: 'gpt-4o', provider: 'openai' });
  });

  it('chatFor resolves the choice through llm-client, and is null without one', () => {
    const resolved = { client: {}, model: 'openai/gpt-4o' };
    const llm = { resolveChosenModel: jest.fn(() => resolved) };
    expect(chatFor({ chatModel: { id: 'gpt-4o', provider: 'openai' } }, { llm })).toBe(resolved);
    expect(llm.resolveChosenModel).toHaveBeenCalledWith({ id: 'gpt-4o', provider: 'openai' });
    expect(chatFor({ chatModel: null }, { llm })).toBeNull();
    expect(chatFor(null, { llm })).toBeNull();
  });
});

describe('AI usage and the conversation, reported with the audit (Roar AI charges)', () => {
  const { collect, aiCall } = require('../../bot/shared/services/kavi/kb-retrieval.service');
  const HISTORY = [{ role: 'user', content: 'Who is the plants mascot?' }, { role: 'assistant', content: 'Kiri, a gecko.' }];
  const roarLlm = (text) => {
    const llm = fakeLlm(text);
    const create = llm.create;
    llm.create = jest.fn(async (p) => ({ ...(await create(p)), usage: { prompt_tokens: 120, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 64 } } }));
    llm.getClient = () => ({ chat: { completions: { create: llm.create } } });
    llm.provider = 'roar';
    llm.effectiveModel = () => 'qwen3.8-27b-lk';
    return llm;
  };

  it('keeps the rewrite call, named by the model that ran, on the grounding result', async () => {
    mockFetch();
    const g = await contextFor('94770000010', 'What colour is it?', { env: ENV, history: HISTORY, llm: roarLlm('Kiri gecko colour') });
    expect(g.calls).toEqual([expect.objectContaining({
      purpose: 'rewrite', provider: 'roar', model: 'qwen3.8-27b-lk', inputTokens: 120, cachedInputTokens: 64, outputTokens: 9, status: 'ok',
    })]);
    expect(g.calls[0].prompt[1].content).toContain('Latest message: What colour is it?');
  });

  it('a first English question makes no rewrite call', async () => {
    mockFetch();
    expect((await contextFor('94770000011', 'Who is the plants mascot?', { env: ENV, llm: roarLlm('x') })).calls).toEqual([]);
  });

  it('collect() names the answer by the pinned model, or by the chosen one', () => {
    const calls = [];
    const llm = { provider: 'roar', effectiveModel: () => 'qwen3.8-27b-lk' };
    const completion = { choices: [{ message: { content: '<think>x</think>Kiri is green.' } }], usage: { prompt_tokens: 900, completion_tokens: 40 } };
    collect(calls, 'answer', { llm })({ requested: 'gpt-4.1-mini', chosen: false, messages: [{ role: 'user', content: 'q' }], completion, latencyMs: 812.4 });
    collect(calls, 'answer', { llm })({ requested: 'qwen3.8-27b', chosen: true, messages: [], completion });
    expect(calls[0]).toMatchObject({ purpose: 'answer', model: 'qwen3.8-27b-lk', inputTokens: 900, outputTokens: 40, latencyMs: 812, response: 'Kiri is green.' });
    expect(calls[1].model).toBe('qwen3.8-27b');
    expect(aiCall({ purpose: 'answer', model: 'm', error: new Error('down') }, { llm })).toMatchObject({ status: 'error', error: 'down', inputTokens: 0 });
  });

  it("record() keeps a teacher's chat out: tokens and outcome only, no question, reply or prompts", async () => {
    const calls = mockFetch();
    const rewrite = { purpose: 'rewrite', model: 'qwen3.8-27b-lk', inputTokens: 180, prompt: [{ role: 'user', content: 'secret q' }], response: 'q rewritten' };
    const answer = { purpose: 'answer', model: 'qwen3.8-27b-lk', inputTokens: 2400, prompt: [{ role: 'user', content: 'secret q' }], response: 'secret a' };
    for (const channel of ['whatsapp', 'voice', undefined]) {
      record('94770000012', { active: true, refuse: false, tenant: 'esoft-demo', versionIds: ['101'], calls: [rewrite] }, 'secret q', 'secret a', { calls: [answer], channel });
    }
    await new Promise((r) => setImmediate(r));
    const bodies = calls.filter((c) => c.url.includes('/api/rumi/audit')).map((c) => JSON.parse(c.opts.body));
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      expect(body).toMatchObject({ question: null, answer: null, versionIds: ['101'] });
      expect(body.usage).toEqual([
        expect.objectContaining({ purpose: 'rewrite', inputTokens: 180, prompt: null, response: null }),
        expect.objectContaining({ purpose: 'answer', inputTokens: 2400, prompt: null, response: null }),
      ]);
      expect(JSON.stringify(body)).not.toContain('secret');
    }
  });

  it('record() sends the admin test chat whole: question, reply and prompts', async () => {
    const calls = mockFetch();
    const answer = { purpose: 'answer', model: 'qwen3.8-27b-lk', prompt: [{ role: 'user', content: 'q' }], response: 'a' };
    record(undefined, { active: true, refuse: false, tenant: 'esoft-demo', versionIds: ['101'], calls: [] }, 'q', 'x'.repeat(6000), { calls: [answer], channel: 'portal' });
    await new Promise((r) => setImmediate(r));
    const body = JSON.parse(calls.find((c) => c.url.includes('/api/rumi/audit')).opts.body);
    expect(body).toMatchObject({ channel: 'portal', question: 'q', usage: [answer] });
    expect(body.answer).toHaveLength(6000);
  });
});

describe('shared curriculum files (access `library`)', () => {
  const LIBRARY = { tenant: 'main-library', versions: [{ versionId: 900, title: 'Grade 6 Geometry', version: 1 }, { versionId: 901, title: 'Grade 7 Geometry', version: 1 }] };
  const MAIN = { ...CHUNK, content: 'A triangle has three sides.', title: 'Grade 6 Geometry', version: 1, versionId: '900', page: 8, score: 0.9 };
  /** A RAG service that, like the real one, only knows each tenant's own chunks. */
  function portalAndRag(access, stored = { 'esoft-demo': [CHUNK], 'main-library': [MAIN] }) {
    const searches = [];
    global.fetch = jest.fn(async (url, opts = {}) => {
      if (String(url).includes('/api/rumi/access/')) return reply(200, access);
      if (!String(url).endsWith('/search')) return reply(200, { ok: true });
      const b = JSON.parse(opts.body);
      searches.push(b);
      const chunks = stored[b.tenant];
      if (chunks instanceof Error) throw chunks;
      return reply(200, { chunks: (chunks || []).filter((c) => b.versionIds.map(String).includes(c.versionId)) });
    });
    return searches;
  }

  it('searches each tenant only for its own versions and merges by score', async () => {
    const searches = portalAndRag({ ...ACCESS, library: LIBRARY });
    const g = await contextFor('94770000000', 'What is a triangle?', { env: ENV });
    expect(searches.map((s) => [s.tenant, s.versionIds])).toEqual([['esoft-demo', [101]], ['main-library', [900, 901]]]);
    expect(g).toMatchObject({ refuse: false, tenant: 'esoft-demo', versionIds: ['900', '101'] });
    expect(g.context).toContain('Grade 6 Geometry · v1 · p. 8');
  });

  it('answers an institution that has only shared files', async () => {
    const searches = portalAndRag({ ...ACCESS, versions: [], library: LIBRARY });
    expect(await contextFor('94770000000', 'What is a triangle?', { env: ENV })).toMatchObject({ refuse: false, versionIds: ['900'] });
    expect(searches.map((s) => s.tenant)).toEqual(['main-library']);
  });

  it('applies to the portal test chat too', async () => {
    portalAndRag({ ...ACCESS, versions: [], library: LIBRARY });
    expect(await contextForTenant('esoft-demo', 'What is a triangle?', { env: ENV })).toMatchObject({ refuse: false, versionIds: ['900'] });
  });

  it.each([[undefined], [null], [{ tenant: 'main-library', versions: [] }]])('never searches shared files when none are assigned (%j)', async (library) => {
    const searches = portalAndRag({ ...ACCESS, library });
    await contextFor('94770000000', 'What is a triangle?', { env: ENV });
    expect(searches.map((s) => s.tenant)).toEqual(['esoft-demo']);
  });

  it('finds a shared file by the number its title names, in its own tenant only', async () => {
    const searches = portalAndRag({ ...ACCESS, library: LIBRARY });
    await contextFor('94770000000', 'Grade 6 triangles', { env: ENV });
    expect(searches.filter((s) => s.topK === 3).map((s) => [s.tenant, s.versionIds])).toEqual([['main-library', [900]]]);
  });

  it('refuses when either search fails, rather than answering from half the materials', async () => {
    portalAndRag({ ...ACCESS, library: LIBRARY }, { 'esoft-demo': [CHUNK], 'main-library': new Error('timeout') });
    expect(await contextFor('94770000000', 'q', { env: ENV })).toMatchObject({ refuse: true, reason: 'unavailable' });
  });
});
