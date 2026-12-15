/**
 * A teacher's lesson plan request is answered, not held up by a video offer.
 */
const mockSendButtons = jest.fn();
const mockRedis = { get: jest.fn(async () => null), setex: jest.fn(async () => 'OK') };
const mockVideos = { lesson_plan: null, coaching: null, reading: null };

jest.mock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn() }));
jest.mock('../../bot/shared/services/whatsapp.service', () => ({ sendInteractiveButtons: mockSendButtons, sendMessage: jest.fn() }));
jest.mock('../../bot/shared/services/feature-intro.service', () => ({ hasSeenIntroVideo: jest.fn(async () => false) }));
jest.mock('../../bot/shared/services/cache/railway-redis.service', () => ({ redis: mockRedis }));
jest.mock('../../bot/shared/constants/feature-videos', () => ({
  FEATURE_VIDEO_URLS: mockVideos,
  CONSENT_BUTTON_LABELS: { show_video: { en: 'Show me' }, just_tell_me: { en: 'Just tell me' } },
}));

const Detector = require('../../bot/shared/services/feature-keyword-detector.service');
const offer = (text) => Detector.detectAndOfferVideo(text, 'user-1', '15550100001', 'en');
const setVideos = (url) => Object.keys(mockVideos).forEach((k) => { mockVideos[k] = url; });

beforeEach(() => { jest.clearAllMocks(); setVideos('https://files.test/intro.mp4'); });

test.each([
  'Make a lesson plan about plants for grade 4',
  'lesson plan photosynthesis',
  'Create a lesson plan for grade 5',
  'I need a lesson plan on fractions, please',
  'lesson plan for පරිසරය',
])('answers "%s" straight away', async (text) => {
  expect(await offer(text)).toBe(false);
  expect(mockSendButtons).not.toHaveBeenCalled();
  expect(mockRedis.setex).not.toHaveBeenCalled();
});

test.each([
  'lesson plan',
  'Can you make a lesson plan?',
  'How do I create a lesson plan for my class',
])('still offers the video for "%s"', async (text) => {
  expect(await offer(text)).toBe(true);
  expect(mockSendButtons).toHaveBeenCalledTimes(1);
});

test('still offers the coaching and reading videos', async () => {
  expect(await offer('I want teaching feedback')).toBe(true);
  expect(await offer('reading test for my students')).toBe(true);
});

test.each(['lesson plan', 'I want teaching feedback', 'reading test'])('never offers a video that does not exist: "%s"', async (text) => {
  setVideos(null);
  expect(await offer(text)).toBe(false);
  expect(mockSendButtons).not.toHaveBeenCalled();
  expect(mockRedis.setex).not.toHaveBeenCalled();
});
