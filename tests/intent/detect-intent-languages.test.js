/**
 * Recognising what a teacher asks for, in Sinhala, Tamil and English.
 */
function loadService(create) {
  jest.resetModules();
  jest.doMock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn() }));
  jest.doMock('../../bot/shared/config/supabase', () => ({ from: jest.fn() }));
  jest.doMock('../../bot/shared/services/llm-client', () => ({
    getClient: () => ({ chat: { completions: { create } } }),
  }));
  return require('../../bot/shared/services/openai.service');
}
const replying = (content) => jest.fn().mockResolvedValue({ choices: [{ message: { content } }] });

afterEach(() => jest.resetModules());

describe('reading the model\'s one-word answer', () => {
  test.each([
    ['lesson_plan', 'lesson_plan'], ['Lesson plan.', 'lesson_plan'], ['"quiz"', 'quiz'],
    ['\n\nvideo', 'video'], ['presentation', 'presentation'], ['general', 'general'], ['not a quiz', 'general'],
  ])('%j → %s', async (content, type) => {
    expect((await loadService(replying(content)).detectIntent('hello')).type).toBe(type);
  });

  test('the prompt names Sinhala and Tamil', async () => {
    const create = replying('general');
    await loadService(create).detectIntent('hello');
    expect(create.mock.calls[0][0].messages[0].content).toMatch(/English, Sinhala, Tamil, Urdu/);
  });
});

describe('when the model returns nothing, keywords decide', () => {
  test.each([
    ['4 ශ්‍රේණියට භාග ගැන පාඩම් සැලසුමක් හදන්න', 'lesson_plan'],
    ['භාග ගැන පාඩම් සැලැස්මක් ඕන', 'lesson_plan'],
    ['ජලය ගැන ඉදිරිපත් කිරීමක් හදන්න', 'presentation'],
    ['ජලය ගැන වීඩියෝවක් පෙන්වන්න', 'video'],
    ['ජලය ගැන ප්‍රශ්නාවලියක් හදන්න', 'quiz'],
    ['ජලය ගැන ප්රශ්නාවලියක් හදන්න', 'quiz'], // typed without the invisible joiner
    ['ජලය කියන්නේ මොකක්ද?', 'general'],
    ['பின்னங்கள் பற்றி பாடத்திட்டம் உருவாக்கவும்', 'lesson_plan'],
    ['நீர் பற்றி விளக்கக்காட்சி உருவாக்கவும்', 'presentation'],
    ['நீர் பற்றிய காணொளி காட்டுங்கள்', 'video'],
    ['நீர் பற்றி வினாடி வினா உருவாக்கவும்', 'quiz'],
    ['நீர் என்றால் என்ன?', 'general'],
    ['Make a lesson plan on fractions', 'lesson_plan'],
    ['What is water?', 'general'],
  ])('%s → %s', async (message, type) => {
    for (const content of [null, '']) {
      expect(await loadService(replying(content)).detectIntent(message)).toEqual({ type, message });
    }
  });
});
