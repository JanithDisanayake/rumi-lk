/**
 * A lesson plan or presentation request, with and without the document service
 * (Gamma). Without it the teacher gets the plan in the chat, not a promise.
 */
const { createFakeDb } = require('../testpaper/helpers/fake-db');

const TEACHER = { id: '00000000-0000-4000-8000-0000000000a1', preferred_language: 'en', phone_number: '15550100001' };
const FROM = '15550100001';
const TEXT = (s) => `${s} `.repeat(12);

let handleTextMessage;
let db;
let WA;
let OpenAI;
let Queue;

function seed() {
  return {
    users: [{ id: TEACHER.id }],
    textbooks: [{ id: 'tb-1', grade: 2, subject: 'math', curriculum: 'corpus' }],
    textbook_toc: [
      { id: 't1', textbook_id: 'tb-1', chapter_number: 1, chapter_title: 'Numbers up to 999', page_start: 1, page_end: 1 },
      { id: 't2', textbook_id: 'tb-1', chapter_number: 2, chapter_title: 'Adding', page_start: 2, page_end: 2 },
    ],
    textbook_pages: [
      { id: 'p1', textbook_id: 'tb-1', textbook_page_number: 1, page_content: TEXT('A 3-digit number has hundreds, tens and ones.') },
      { id: 'p2', textbook_id: 'tb-1', textbook_page_number: 2, page_content: TEXT('Add the ones first, then the tens, then the hundreds.') },
    ],
  };
}

/** Any method on these stubs resolves to "nothing to do". */
function inert(explicit = {}) {
  return new Proxy(explicit, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === 'symbol' || prop === 'then' || prop === '__esModule') return undefined;
      target[prop] = jest.fn().mockResolvedValue(null);
      return target[prop];
    },
  });
}

function load({ type, gamma }) {
  jest.resetModules();
  process.env.OPENROUTER_API_KEY = 'test-key';
  delete process.env.GAMMA_API_KEY;
  if (gamma) process.env.GAMMA_API_KEY = 'test-gamma';
  db = createFakeDb(seed());
  jest.doMock('../../bot/shared/config/supabase', () => db);
  jest.doMock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn(), LOGS_DIR: '/tmp' }));
  jest.doMock('../../bot/shared/services/cache/railway-redis.service', () => inert({
    set: jest.fn().mockResolvedValue(false), get: jest.fn().mockResolvedValue(null), delete: jest.fn().mockResolvedValue(true), redis: inert(),
  }));
  WA = inert({
    sendMessage: jest.fn().mockResolvedValue(true),
    sendInteractiveMessage: jest.fn().mockResolvedValue(true),
    sendInteractiveButtons: jest.fn().mockResolvedValue(true),
    sendDocument: jest.fn().mockResolvedValue(true),
    downloadMedia: jest.fn(),
    startContinuousTypingIndicator: jest.fn(() => ({ stop: jest.fn() })),
  });
  jest.doMock('../../bot/shared/services/whatsapp.service', () => WA);
  jest.doMock('../../bot/shared/services/queue', () => ({ queueJob: jest.fn().mockResolvedValue('job-1') }));
  // General AI chat: what the text would reach if the test-paper line let it through.
  OpenAI = inert({
    detectIntent: jest.fn().mockResolvedValue({ type }),
    getResponseWithFormat: jest.fn().mockResolvedValue('A friendly AI reply.'),
  });
  jest.doMock('../../bot/shared/services/openai.service', () => OpenAI);
  // An LLM service whose JSON repair package is installed only with the bot's own dependencies (absent in CI's root job).
  jest.doMock('../../bot/shared/services/gpt5-mini.service', () => inert());
  jest.doMock('../../bot/shared/services/exam-checker/annotation.service', () => inert());
  jest.doMock('../../bot/shared/services/feature-registration.service', () => inert());
  jest.doMock('../../bot/shared/services/portal-invite.service', () => inert());
  Queue = { createAndQueue: jest.fn().mockResolvedValue('req-1') };
  jest.doMock('../../bot/shared/services/lesson-plan-queue.service', () => Queue);
  jest.doMock('../../bot/shared/services/pdf-report.service', () => inert());
  jest.doMock('../../bot/shared/services/llm-client', () => ({ getClient: () => inert() }));
  jest.doMock('../../bot/shared/utils/language-cache', () => inert({
    getUserLanguage: jest.fn().mockResolvedValue('en'), setUserLanguage: jest.fn(), setLanguageLock: jest.fn(),
  }));
  jest.doMock('../../bot/shared/database/bot-helpers', () => inert({
    getOrCreateUser: jest.fn().mockResolvedValue(TEACHER),
    getOrCreateSession: jest.fn().mockResolvedValue('session-1'),
  }));
  jest.doMock('../../bot/shared/services/feature-registration.service', () => inert({ isPendingName: jest.fn().mockResolvedValue(false) }));
  jest.doMock('../../bot/shared/services/quiz/quiz-session.service', () => inert());
  jest.doMock('../../bot/shared/services/quiz/video-quiz-share.service', () => inert({
    parseShareCode: jest.fn(() => null), consumeJoinReply: jest.fn().mockResolvedValue(false),
  }));
  jest.doMock('../../bot/shared/services/student-video-feedback.service', () => inert({ consumeReasonIfPending: jest.fn().mockResolvedValue(false) }));
  require('../../bot/shared/config/feature-availability').overrides.load(process.env);
  ({ handleTextMessage } = require('../../bot/shared/handlers/text-message.handler'));
}

afterEach(() => {
  delete process.env.GAMMA_API_KEY;
  jest.resetModules();
});

const ask = (body) => handleTextMessage({ id: 'wamid.d1', from: FROM, type: 'text', text: { body } }, FROM, body, TEACHER);

describe.each([['lesson_plan', /lesson plan itself/], ['presentation', /slide-by-slide outline/]])('%s request', (type, note) => {
  test('no document service: answered in the chat, nothing queued', async () => {
    load({ type, gamma: false });
    await ask('4 ශ්‍රේණියට භාග ගැන හදන්න');
    expect(Queue.createAndQueue).not.toHaveBeenCalled();
    expect(OpenAI.getResponseWithFormat).toHaveBeenCalledTimes(1);
    expect(OpenAI.getResponseWithFormat.mock.calls[0][5]).toMatch(note);
    expect(OpenAI.getResponseWithFormat.mock.calls[0][6].maxTokens).toBe(2000);
    expect(WA.sendMessage.mock.calls.map((c) => c[1])).toEqual(['A friendly AI reply.']);
  });

  test('with it: queued as a document, as before', async () => {
    load({ type, gamma: true });
    await ask('4 ශ්‍රේණියට භාග ගැන හදන්න');
    expect(Queue.createAndQueue).toHaveBeenCalledWith(expect.objectContaining({ contentType: type }));
    expect(OpenAI.getResponseWithFormat).not.toHaveBeenCalled();
  });
});

describe('wording of a plan written in the chat', () => {
  let note;
  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../bot/shared/config/supabase', () => createFakeDb(seed()));
    ({ writeInChatNote: note } = require('../../bot/shared/services/document-generation.service'));
  });

  test.each([
    ['Sinhala', '4 ශ්‍රේණියට භාග ගැන පාඩම් සැලසුමක් හදන්න', 'කළුලෑල්ල', 'கரும்பலகை'],
    ['Tamil', '4ஆம் வகுப்புக்கு பின்னங்கள் பற்றி பாடத்திட்டம் உருவாக்கவும்', 'கரும்பலகை', 'කළුලෑල්ල'],
  ])('%s request: textbook wording that overrides the chat style', (_, request, own, other) => {
    for (const type of ['lesson_plan', 'presentation']) {
      expect(note(type, request)).toMatch(/overrides every style rule above/);
      expect(note(type, request)).toContain(own);
      expect(note(type, request)).not.toContain(other);
    }
  });

  test('other languages and no text: unchanged', () => {
    for (const request of ['Make a lesson plan on fractions', 'لیسن پلان بنا دو', undefined]) {
      expect(note('lesson_plan', request)).not.toMatch(/WORDING OF THIS DOCUMENT/);
    }
  });

  test('the teacher\'s message reaches the wording rules', async () => {
    load({ type: 'lesson_plan', gamma: false });
    await ask('4ஆம் வகுப்புக்கு பின்னங்கள் பற்றி பாடத்திட்டம் உருவாக்கவும்');
    expect(OpenAI.getResponseWithFormat.mock.calls[0][5]).toContain('கரும்பலகை');
  });
});
