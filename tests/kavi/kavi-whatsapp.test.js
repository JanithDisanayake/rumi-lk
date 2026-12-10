/** /api/kavi/whatsapp — the portal's Settings page shows the linked-device status and QR code. */
const express = require('express');

jest.mock('../../bot/shared/utils/logger', () => ({ logToFile: jest.fn() }));
let mockState;
const mockReset = jest.fn(async () => {});
jest.mock('../../bot/shared/services/messaging/baileys-connection', () => ({ getPairingState: () => mockState, resetSession: () => mockReset() }));
jest.mock('../../bot/shared/services/messaging/pairing-routes', () => ({ qrToSvg: (qr) => `<svg>${qr}</svg>` }));

describe('/api/kavi/whatsapp', () => {
  const saved = { ...process.env };
  let server; let base;
  beforeAll(async () => {
    const app = express();
    app.use('/api/kavi', require('../../bot/shared/routes/kavi.routes'));
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}/api/kavi/whatsapp`;
  });
  afterAll(() => { process.env = saved; return new Promise((r) => server.close(r)); });
  beforeEach(() => {
    process.env.KAVI_SERVICE_KEY = 'test-key';
    process.env.CHANNEL_DRIVER = 'baileys';
    mockReset.mockClear();
    mockState = { status: 'waiting_for_scan', qr: 'code', updatedAt: 't', store: 'postgres' };
  });
  const call = (path = '', method = 'GET', key = 'test-key') => fetch(base + path, { method, headers: { 'x-api-key': key } });

  test('needs the service key', async () => {
    expect((await call('', 'GET', 'wrong')).status).toBe(401);
    expect((await call('/reset', 'POST', 'wrong')).status).toBe(401);
    expect(mockReset).not.toHaveBeenCalled();
  });

  test('gives the code only while waiting for a scan, and is never cached', async () => {
    const res = await call();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'waiting_for_scan', updatedAt: 't', canReset: false, qrSvg: '<svg>code</svg>' });
    mockState = { ...mockState, status: 'connected' };
    expect((await (await call()).json()).qrSvg).toBeNull();
  });

  test('is off on the WhatsApp Cloud API', async () => {
    process.env.CHANNEL_DRIVER = 'meta';
    expect((await (await call()).json()).status).toBe('off');
    expect((await call('/reset', 'POST')).status).toBe(409);
  });

  test('resets only a session that has ended', async () => {
    for (const status of ['connected', 'waiting_for_scan', 'connecting']) {
      mockState = { ...mockState, status };
      expect((await call('/reset', 'POST')).status).toBe(409);
    }
    expect(mockReset).not.toHaveBeenCalled();
    mockState = { ...mockState, status: 'logged_out' };
    expect((await (await call()).json()).canReset).toBe(true);
    expect((await call('/reset', 'POST')).status).toBe(200);
    expect(mockReset).toHaveBeenCalledTimes(1);
  });
});
