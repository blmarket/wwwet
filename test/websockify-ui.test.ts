import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type http from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { ROOT_DIR, findChromium, waitForCondition } from './helpers/e2e-utils.ts';
import {
  assertGoldenScreenshot,
  launchChromium,
  startDistServer,
  type ChromiumSession,
} from './helpers/chromium-cdp.ts';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const VIEWPORT_WIDTH = 1920;
const VIEWPORT_HEIGHT = 1080;

const GOLDEN_SCREENSHOT_PATH = path.join(ROOT_DIR, 'docs', 'websockify-error-1920x1080.png');

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, payload]);
}

function acceptMockWs(req: http.IncomingMessage, socket: Duplex, initialBytes?: Buffer): void {
  const wsKey = req.headers['sec-websocket-key'];
  if (typeof wsKey !== 'string' || !wsKey) {
    socket.destroy();
    return;
  }
  const acceptKey = crypto
    .createHash('sha1')
    .update(wsKey + WS_GUID)
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '',
      '',
    ].join('\r\n')
  );

  if (initialBytes && initialBytes.length > 0) {
    socket.write(encodeWsFrame(0x2, initialBytes));
  }

  socket.on('error', () => {});
}

test('integration: shows websockify error banner at 1920x1080, matches golden screenshot, and clears on Retry', async (t) => {
  const chromiumBin = findChromium();
  if (!chromiumBin) {
    t.skip('Chromium binary not found (set WWWET_CHROMIUM_BIN to override)');
    return;
  }

  let websockifyEnabled = false;
  const distServer = await startDistServer({
    onUpgrade: (req, socket) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (!websockifyEnabled || url.pathname !== '/ws') {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
      }

      const token = url.searchParams.get('token');
      if (token === 'localhost-ssh') {
        acceptMockWs(req, socket, Buffer.from('SSH-2.0-OpenSSH_9.6\r\n', 'utf8'));
      } else if (token === 'localhost-et') {
        acceptMockWs(req, socket);
      } else {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
      }
    },
  });

  let browser: ChromiumSession | null = null;
  try {
    browser = await launchChromium({
      chromiumBin,
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT, mobile: false },
      initScript: `Date.prototype.toLocaleTimeString = () => '00:00:00';`,
    });
    const { cdp } = browser;
    await cdp.send('Page.navigate', { url: `${distServer.url}/` });

    // Wait for the websockify error banner to appear and fonts to finish loading
    const bannerState = await waitForCondition(async () => {
      return cdp.evaluate<{
        visible: boolean;
        title: string;
        errors: string[];
        hint: string;
      } | null>(`(async () => {
        const banner = document.getElementById('ws-error-banner');
        const btn = document.getElementById('btn-recheck-ws');
        if (!banner || banner.hidden || (btn && btn.disabled)) return null;
        if ('fonts' in document) await document.fonts.ready;
        return {
          visible: !banner.hidden,
          title: document.getElementById('ws-error-title')?.textContent?.trim() || '',
          errors: Array.from(document.querySelectorAll('#ws-error-list li')).map((li) => li.textContent?.trim() || ''),
          hint: document.getElementById('ws-error-hint')?.textContent?.trim() || '',
        };
      })()`);
    }, 10000, 100);

    assert.equal(bannerState.visible, true);
    assert.match(bannerState.title, /websockify/i);
    assert.equal(bannerState.errors.length, 2);
    assert.match(bannerState.errors[0], /localhost-ssh/);
    assert.match(bannerState.errors[1], /localhost-et/);
    assert.match(bannerState.hint, /--target-config/);

    // Capture 1920x1080 screenshot and compare against golden
    const pngBuf = await cdp.capturePng();
    assertGoldenScreenshot(pngBuf, {
      goldenPath: process.env.WWWET_SCREENSHOT_OUT || GOLDEN_SCREENSHOT_PATH,
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      actualTmpName: 'wwwet-websockify-error-1920x1080.actual.png',
    });

    // Now enable websockify mock, click Retry, and verify the banner clears
    websockifyEnabled = true;
    await cdp.evaluate(`document.getElementById('btn-recheck-ws')?.click()`);

    const cleared = await waitForCondition(async () => {
      return cdp.evaluate<boolean>(`(() => {
        const banner = document.getElementById('ws-error-banner');
        const btn = document.getElementById('btn-recheck-ws');
        return Boolean(banner && banner.hidden && btn && !btn.disabled);
      })()`);
    }, 10000, 100);
    assert.equal(cleared, true);
  } finally {
    await browser?.close();
    await distServer.close();
  }
});
