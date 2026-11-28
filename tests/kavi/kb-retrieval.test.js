/**
 * Kavi grounding: who gets grounded answers, when Rumi refuses, and what is
 * sent to the portal and the RAG service.
 */

jest.mock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn() }));

const kavi = require('../../bot/shared/services/kavi/kavi-client.service');
const { contextFor, record, buildContext } = require('../../bot/shared/services/kavi/kb-retrieval.service');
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
    expect(await contextFor('94770000000', 'cricket?', { env: ENV })).toEqual({ active: false });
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
      [expect.stringContaining('/api/rumi/audit'), expect.objectContaining({ event: 'answer', phone: '94770000000', versionIds: ['101'] })],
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
