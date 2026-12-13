import test from 'node:test';
import assert from 'node:assert/strict';
import { findChromium, waitForCondition } from './helpers/e2e-utils.ts';
import { launchChromium, startDistServer, type ChromiumSession } from './helpers/chromium-cdp.ts';

const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";
const ALLOWED_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

test('integration: shows CSP warning banner when server blocks WASM/blob and clears when allowed', async (t) => {
  const chromiumBin = findChromium();
  if (!chromiumBin) {
    t.skip('Chromium binary not found (set WWWET_CHROMIUM_BIN to override)');
    return;
  }

  let currentCsp = STRICT_CSP;
  const distServer = await startDistServer({
    extraHeaders: () => ({ 'Content-Security-Policy': currentCsp }),
  });

  let browser: ChromiumSession | null = null;
  try {
    browser = await launchChromium({
      chromiumBin,
      windowSize: { width: 1280, height: 800 },
      tmpPrefix: 'wwwet-csp-ui-',
    });
    const { cdp } = browser;

    // 1. Navigate with strict CSP (no wasm-unsafe-eval, no blob: in img-src)
    await cdp.send('Page.navigate', { url: `${distServer.url}/` });

    const warningState = await waitForCondition(async () => {
      return cdp.evaluate<{
        visible: boolean;
        title: string;
        items: string[];
        hint: string;
        hudVisible: boolean;
        hudText: string;
      } | null>(`(() => {
        const banner = document.getElementById('capability-warning-banner');
        const hudWarn = document.getElementById('hud-capability-warning');
        const sel = document.getElementById('input-target');
        if (!banner || banner.hidden || !sel || sel.options.length === 0) return null;
        return {
          visible: !banner.hidden,
          title: document.getElementById('capability-warning-title')?.textContent?.trim() || '',
          items: Array.from(document.querySelectorAll('#capability-warning-list li')).map((li) => li.textContent?.trim() || ''),
          hint: document.getElementById('capability-warning-hint')?.textContent?.trim() || '',
          hudVisible: Boolean(hudWarn && !hudWarn.hidden),
          hudText: hudWarn?.textContent?.trim() || '',
        };
      })()`);
    }, 10000);

    assert.equal(warningState.visible, true);
    assert.match(warningState.title, /Content-Security-Policy/i);
    assert.equal(warningState.items.length, 2);
    assert.match(warningState.items[0]!, /WebAssembly/i);
    assert.match(warningState.items[1]!, /blob:/i);
    assert.match(warningState.hint, /wasm-unsafe-eval/);
    assert.match(warningState.hint, /blob:/);
    assert.equal(warningState.hudVisible, true);
    assert.match(warningState.hudText, /wasm-unsafe-eval/);

    // Dismiss button hides the panel banner
    await cdp.evaluate(`document.getElementById('btn-dismiss-capability-warning')?.click()`);
    const dismissed = await cdp.evaluate<boolean>(
      `Boolean(document.getElementById('capability-warning-banner')?.hidden)`
    );
    assert.equal(dismissed, true);

    // 2. Switch server to allow wasm-unsafe-eval and img-src blob:, then reload
    currentCsp = ALLOWED_CSP;
    await cdp.send('Page.navigate', { url: `${distServer.url}/?allowed=1` });

    // Wait for boot to complete (targets populated and capability check finished)
    await waitForCondition(async () => {
      return cdp.evaluate<boolean>(`(() => {
        const sel = document.getElementById('input-target');
        const btn = document.getElementById('btn-recheck-ws');
        return Boolean(sel && sel.options.length > 0 && btn && !btn.disabled);
      })()`);
    }, 5000).catch(async (err) => {
      const diag = await cdp.evaluate<string>(`JSON.stringify({
        href: location.href,
        options: document.getElementById('input-target')?.options?.length,
        wsHidden: document.getElementById('ws-error-banner')?.hidden,
        capHidden: document.getElementById('capability-warning-banner')?.hidden,
        btnDisabled: document.getElementById('btn-recheck-ws')?.disabled,
        log: document.getElementById('log-box')?.textContent
      })`);
      throw new Error(`${err instanceof Error ? err.message : String(err)} | diag=${diag}`);
    });

    const allowedState = await cdp.evaluate<{
      bannerHidden: boolean;
      hudHidden: boolean;
    }>(`(() => ({
      bannerHidden: Boolean(document.getElementById('capability-warning-banner')?.hidden),
      hudHidden: Boolean(document.getElementById('hud-capability-warning')?.hidden),
    }))()`);

    assert.equal(allowedState.bannerHidden, true);
    assert.equal(allowedState.hudHidden, true);
  } finally {
    await browser?.close();
    await distServer.close();
  }
});
