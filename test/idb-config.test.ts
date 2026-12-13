import test from 'node:test';
import assert from 'node:assert/strict';
import { findChromium, waitForCondition } from './helpers/e2e-utils.ts';
import { launchChromium, startDistServer, type ChromiumSession } from './helpers/chromium-cdp.ts';

test('integration: IDB v1->v2 migration, shared public keys, and per-target SSH usernames', async (t) => {
  const chromiumBin = findChromium();
  if (!chromiumBin) {
    t.skip('Chromium binary not found (set WWWET_CHROMIUM_BIN to override)');
    return;
  }

  const testConfig = {
    wsPath: '/ws',
    targets: [
      {
        id: 'localhost',
        label: 'localhost',
        sshToken: 'localhost-ssh',
        etToken: 'localhost-et',
        etTerminalPath: 'etterminal',
      },
      {
        id: 'bf',
        label: 'bf host',
        user: 'default-bf-user',
        sshToken: 'bf-ssh',
        etToken: 'bf-et',
        etTerminalPath: 'etterminal',
      },
    ],
  };

  const distServer = await startDistServer({
    customHandler: (_req, res, url) => {
      if (url.pathname === '/config.json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(testConfig));
        return true;
      }
      if (url.pathname === '/seed') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>seed</body></html>');
        return true;
      }
      return false;
    },
  });

  const httpPort = distServer.port;
  let browser: ChromiumSession | null = null;
  try {
    browser = await launchChromium({
      chromiumBin,
      tmpPrefix: 'wwwet-idb-chromium-',
    });
    const { cdp } = browser;

    // 1. Seed a v1 IndexedDB database on the same origin before opening the app
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/seed` });
    await waitForCondition(() => cdp!.evaluate<boolean>(`document.readyState === 'complete'`));

    await cdp.evaluate(`(async () => {
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('wwwet-state', 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('kv');
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('kv', 'readwrite');
          const kv = tx.objectStore('kv');
          kv.put({
            rpId: '127.0.0.1',
            credentialIdB64Url: 'cred-shared-1',
            qBytesB64: 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
            publicKeyBlobB64: 'AAAA',
            authorizedKeysLine: 'sk-ecdsa-sha2-nistp256@openssh.com AAAA blmarket@127.0.0.1',
          }, 'webauthn_key_meta');
          kv.put('blmarket', 'ssh_username');
          kv.put('localhost', 'ssh_target_id');
          kv.put('SHA256:local-host-fp', 'ssh_host_fingerprint:localhost');
          kv.put('SHA256:bf-host-fp', 'ssh_host_fingerprint:bf');
          kv.put(16, 'terminal_font_size');
          kv.put({ stale: true }, 'et_session_state');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    })()`);

    // 2. Navigate to app and verify v1 -> v2 migration + initial UI state for localhost
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });

    const initial = await waitForCondition(async () => {
      return cdp!.evaluate<{
        target: string;
        user: string;
        hostFp: string;
        authKeys: string;
        keyBoxHidden: boolean;
        keyMetaHidden: boolean;
        orderOk: boolean;
        connectAlignedRight: boolean;
      } | null>(`(() => {
        const registerBtn = document.getElementById('btn-register-key');
        const keyBox = document.getElementById('key-box');
        const target = document.getElementById('input-target');
        const user = document.getElementById('input-user');
        const hostFp = document.getElementById('input-hostfp');
        const connectBtn = document.getElementById('btn-panel-connect');
        const keyMeta = document.getElementById('key-meta');
        const logBox = document.getElementById('log-box');
        const authKeys = document.getElementById('authkeys-out');
        if (!target || !target.options.length || !user.value) return null;

        const ordered = [registerBtn, keyBox, target, user, hostFp, connectBtn, keyMeta, logBox];
        let orderOk = true;
        for (let i = 0; i < ordered.length - 1; i++) {
          const cmp = ordered[i].compareDocumentPosition(ordered[i + 1]);
          if (!(cmp & Node.DOCUMENT_POSITION_FOLLOWING)) {
            orderOk = false;
            break;
          }
        }
        const connectWrap = connectBtn.parentElement;
        const connectAlignedRight = getComputedStyle(connectWrap).justifyContent === 'flex-end';

        return {
          target: target.value,
          user: user.value,
          hostFp: hostFp.value,
          authKeys: authKeys.value,
          keyBoxHidden: keyBox.hidden,
          keyMetaHidden: keyMeta.hidden,
          orderOk,
          connectAlignedRight,
        };
      })()`);
    });

    assert.equal(initial.target, 'localhost');
    assert.equal(initial.user, 'blmarket');
    assert.equal(initial.hostFp, 'SHA256:local-host-fp');
    assert.equal(initial.keyBoxHidden, false);
    assert.equal(initial.keyMetaHidden, false);
    assert.match(initial.authKeys, /blmarket@127\.0\.0\.1/);
    assert.equal(initial.orderOk, true);
    assert.equal(initial.connectAlignedRight, true);

    // 2b. Verify one-tap Copy button (navigator.clipboard and execCommand fallback) and tap-to-select textarea
    const copyViaClipboard = await cdp.evaluate<{
      copiedText: string | null;
      buttonText: string;
      hasCopiedClass: boolean;
      logHasCopied: boolean;
    }>(`(async () => {
      let captured = null;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            captured = text;
          },
        },
      });
      const btn = document.getElementById('btn-copy-key');
      btn.click();
      await new Promise((r) => setTimeout(r, 50));
      return {
        copiedText: captured,
        buttonText: btn.textContent?.trim() || '',
        hasCopiedClass: btn.classList.contains('copied'),
        logHasCopied: (document.getElementById('log-box')?.textContent || '').includes('Copied public key to clipboard.'),
      };
    })()`);
    assert.equal(copyViaClipboard.copiedText, initial.authKeys);
    assert.equal(copyViaClipboard.buttonText, 'Copied!');
    assert.equal(copyViaClipboard.hasCopiedClass, true);
    assert.equal(copyViaClipboard.logHasCopied, true);

    const copyViaFallback = await cdp.evaluate<{
      execCommandCalled: boolean;
      selectedText: string;
      buttonText: string;
      readOnlyPreserved: boolean;
    }>(`(async () => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error('NotAllowedError');
          },
        },
      });
      let execCommandCalled = false;
      let selectedText = '';
      const origExecCommand = document.execCommand?.bind(document);
      document.execCommand = (cmd) => {
        if (cmd === 'copy') {
          execCommandCalled = true;
          const el = document.getElementById('authkeys-out');
          selectedText = el.value.slice(el.selectionStart, el.selectionEnd);
          return true;
        }
        return origExecCommand ? origExecCommand(cmd) : false;
      };
      const btn = document.getElementById('btn-copy-key');
      btn.textContent = 'Copy';
      btn.classList.remove('copied');
      btn.click();
      await new Promise((r) => setTimeout(r, 50));
      const el = document.getElementById('authkeys-out');
      return {
        execCommandCalled,
        selectedText,
        buttonText: btn.textContent?.trim() || '',
        readOnlyPreserved: el.readOnly,
      };
    })()`);
    assert.equal(copyViaFallback.execCommandCalled, true);
    assert.equal(copyViaFallback.selectedText, initial.authKeys);
    assert.equal(copyViaFallback.buttonText, 'Copied!');
    assert.equal(copyViaFallback.readOnlyPreserved, true);

    const tapSelect = await cdp.evaluate<{ start: number; end: number; len: number }>(`(() => {
      const el = document.getElementById('authkeys-out');
      el.setSelectionRange(0, 0);
      el.click();
      return { start: el.selectionStart, end: el.selectionEnd, len: el.value.length };
    })()`);
    assert.equal(tapSelect.start, 0);
    assert.equal(tapSelect.end, tapSelect.len);

    // Verify IDB schema was upgraded to v2 and legacy kv store was removed
    const dbSchema = await cdp.evaluate<{ version: number; stores: string[] }>(`(async () => {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('wwwet-state');
        req.onsuccess = () => {
          const db = req.result;
          const info = { version: db.version, stores: Array.from(db.objectStoreNames).sort() };
          db.close();
          resolve(info);
        };
        req.onerror = () => reject(req.error);
      });
    })()`);
    assert.equal(dbSchema.version, 2);
    assert.deepEqual(dbSchema.stores, ['prefs', 'targets']);

    // 3. Switch target to 'bf':
    //    - user falls back to config.json's default ('default-bf-user'), NOT 'blmarket'
    //    - hostFp loads bf's migrated fingerprint
    //    - shared public key stays visible in #authkeys-out
    await cdp.evaluate(`(() => {
      const sel = document.getElementById('input-target');
      sel.value = 'bf';
      sel.dispatchEvent(new Event('change'));
    })()`);

    const bfInitial = await waitForCondition(async () => {
      return cdp!.evaluate<{
        target: string;
        user: string;
        hostFp: string;
        authKeys: string;
      } | null>(`(() => {
        const target = document.getElementById('input-target').value;
        const user = document.getElementById('input-user').value;
        const hostFp = document.getElementById('input-hostfp').value;
        const authKeys = document.getElementById('authkeys-out').value;
        if (target !== 'bf' || user !== 'default-bf-user') return null;
        return { target, user, hostFp, authKeys };
      })()`);
    });

    assert.equal(bfInitial.user, 'default-bf-user');
    assert.equal(bfInitial.hostFp, 'SHA256:bf-host-fp');
    assert.match(bfInitial.authKeys, /blmarket@127\.0\.0\.1/);

    // 4. Set bf's username to 'blemx', switch to localhost and back to verify isolation
    await cdp.evaluate(`(() => {
      const user = document.getElementById('input-user');
      user.value = 'blemx';
      user.dispatchEvent(new Event('change'));
    })()`);

    await waitForCondition(async () => {
      return cdp!.evaluate<boolean>(`(async () => {
        return new Promise((resolve, reject) => {
          const req = indexedDB.open('wwwet-state', 2);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('targets', 'readonly');
            const g = tx.objectStore('targets').get('bf');
            g.onsuccess = () => { db.close(); resolve(g.result?.username === 'blemx'); };
            g.onerror = () => reject(g.error);
          };
          req.onerror = () => reject(req.error);
        });
      })()`);
    });

    await cdp.evaluate(`(() => {
      const sel = document.getElementById('input-target');
      sel.value = 'localhost';
      sel.dispatchEvent(new Event('change'));
    })()`);

    const backToLocal = await waitForCondition(async () => {
      return cdp!.evaluate<{ user: string; hostFp: string; authKeys: string } | null>(`(() => {
        const user = document.getElementById('input-user').value;
        const hostFp = document.getElementById('input-hostfp').value;
        const authKeys = document.getElementById('authkeys-out').value;
        if (user !== 'blmarket') return null;
        return { user, hostFp, authKeys };
      })()`);
    });
    assert.equal(backToLocal.user, 'blmarket');
    assert.equal(backToLocal.hostFp, 'SHA256:local-host-fp');
    assert.match(backToLocal.authKeys, /blmarket@127\.0\.0\.1/);

    // Switch back to bf and reload page to verify persistence across reload
    await cdp.evaluate(`(() => {
      const sel = document.getElementById('input-target');
      sel.value = 'bf';
      sel.dispatchEvent(new Event('change'));
    })()`);

    await waitForCondition(() =>
      cdp!.evaluate<boolean>(`document.getElementById('input-user').value === 'blemx'`)
    );

    await cdp.send('Page.reload');

    const afterReload = await waitForCondition(async () => {
      return cdp!.evaluate<{
        target: string;
        user: string;
        hostFp: string;
        authKeys: string;
      } | null>(`(() => {
        const target = document.getElementById('input-target').value;
        const user = document.getElementById('input-user').value;
        const hostFp = document.getElementById('input-hostfp').value;
        const authKeys = document.getElementById('authkeys-out').value;
        if (target !== 'bf' || user !== 'blemx') return null;
        return { target, user, hostFp, authKeys };
      })()`);
    });
    assert.equal(afterReload.target, 'bf');
    assert.equal(afterReload.user, 'blemx');
    assert.equal(afterReload.hostFp, 'SHA256:bf-host-fp');
    assert.match(afterReload.authKeys, /blmarket@127\.0\.0\.1/);
  } finally {
    await browser?.close();
    await distServer.close();
  }
});
