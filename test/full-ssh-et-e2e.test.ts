import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SshClient, bootstrapEtOverSsh } from '../src/lib/ssh-client.ts';
import { EtClient } from '../src/lib/et-client.ts';
import {
  buildSkEcdsaPublicKeyBlob,
  buildWebAuthnSshSignature,
  formatAuthorizedKeysLine,
  u8ToB64Url,
  type SshPublicKeySigner,
} from '../src/lib/webauthn-ssh.ts';
import { findEtBackendBins, startEtBackend } from './helpers/et-backend.ts';

interface SimulatedWebAuthnSigner extends SshPublicKeySigner {
  authorizedKeysLine: string;
}

function createSimulatedWebAuthnSigner({
  rpId,
  origin,
}: {
  rpId: string;
  origin: string;
}): SimulatedWebAuthnSigner {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const jwk = publicKey.export({ format: 'jwk' });
  const qBytes = new Uint8Array(65);
  qBytes[0] = 0x04;
  qBytes.set(Buffer.from(jwk.x!, 'base64url'), 1);
  qBytes.set(Buffer.from(jwk.y!, 'base64url'), 33);

  const publicKeyBlob = buildSkEcdsaPublicKeyBlob(qBytes, rpId);
  const authorizedKeysLine = formatAuthorizedKeysLine(qBytes, rpId, 'test@wwwet');
  let signCount = 1;

  return {
    algorithm: 'webauthn-sk-ecdsa-sha2-nistp256@openssh.com',
    publicKeyBlob,
    authorizedKeysLine,
    async sign(signingBlob: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
      const clientDataJSON = JSON.stringify({
        type: 'webauthn.get',
        challenge: u8ToB64Url(signingBlob),
        origin,
        crossOrigin: false,
      });
      const clientDataBytes = Buffer.from(clientDataJSON, 'utf8');
      const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest();

      const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
      const authData = Buffer.alloc(37);
      rpIdHash.copy(authData, 0);
      authData[32] = 0x01;
      authData.writeUInt32BE(signCount++, 33);

      const derSig = crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey);
      return buildWebAuthnSshSignature({
        authenticatorData: authData,
        clientDataJSON: clientDataBytes,
        derSignature: derSig,
        origin,
      });
    },
  };
}

test('Full E2E via standalone server: static assets + WebAuthn SSH -> etterminal bootstrap -> ET session -> disconnect -> silent ET recovery', async (t) => {
  const bins = findEtBackendBins();
  if (!bins) {
    t.skip('sshd, eternal-terminal, or wwwet-standalone/websockify not available');
    return;
  }

  const signer = createSimulatedWebAuthnSigner({
    rpId: 'ssh.blmarket.net',
    origin: 'https://ssh.blmarket.net',
  });

  const backend = await startEtBackend({
    bins,
    tmpPrefix: 'wwwet-full-',
    useDistDirectly: true,
    initialAuthorizedKeys: `${signer.authorizedKeysLine}\n`,
  });

  let ssh: SshClient | null = null;
  let etClient: EtClient | null = null;
  try {
    const { wsPort, hostKeyPath, etBinDir, serverFifo } = backend;

    // Step 0: Verify standalone server serves static web assets & ES modules
    const indexRes = await fetch(`http://127.0.0.1:${wsPort}/`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    const scriptMatch = indexHtml.match(/<script[^>]+src="([^"]+\.js)"/);
    assert.ok(scriptMatch, 'index.html should reference a built JS module');

    const configRes = await fetch(`http://127.0.0.1:${wsPort}/config.json`);
    assert.equal(configRes.status, 200);
    const configJson = (await configRes.json()) as { wsPath?: string };
    assert.equal(configJson.wsPath, '/ws');

    const jsRes = await fetch(`http://127.0.0.1:${wsPort}${scriptMatch[1]}`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /javascript/);

    // Step 1a: Initial registration step — retrieve & pin SSH host key fingerprint
    const sshWsUrl = `ws://127.0.0.1:${wsPort}/ws?token=localhost-ssh`;
    const probeSsh = new SshClient({ wsUrl: sshWsUrl });
    const pinnedFingerprint = await probeSsh.fetchHostKeyFingerprint();
    const expectedFromKeygen = execFileSync('ssh-keygen', ['-lf', `${hostKeyPath}.pub`], {
      encoding: 'utf8',
    })
      .trim()
      .split(/\s+/)[1];
    assert.equal(pinnedFingerprint, expectedFromKeygen);

    // Step 1b: Subsequent connection with mismatched or empty fingerprint must be rejected
    const badFpSsh = new SshClient({ wsUrl: sshWsUrl });
    await assert.rejects(
      () => badFpSsh.connect({ expectedHostKeyFingerprint: 'SHA256:mismatchedFingerprintValue' }),
      /SSH host key mismatch/
    );
    badFpSsh.close();

    const emptyFpSsh = new SshClient({ wsUrl: sshWsUrl });
    await assert.rejects(
      () => emptyFpSsh.connect({ expectedHostKeyFingerprint: '' }),
      /SSH host key mismatch/
    );
    emptyFpSsh.close();

    // Step 1c: Hardware WebAuthn SSH bootstrap via websockify ?token=localhost-ssh with verified pinned fingerprint
    ssh = new SshClient({ wsUrl: sshWsUrl });
    await ssh.connect({ expectedHostKeyFingerprint: pinnedFingerprint });
    await ssh.authenticatePublicKey(os.userInfo().username, signer);

    const { clientId, passkey } = await bootstrapEtOverSsh(ssh, {
      etTerminalPath: path.join(etBinDir, 'etterminal'),
      serverFifo,
    });
    ssh.close();

    assert.equal(clientId.length, 16);
    assert.equal(passkey.length, 32);

    // Step 2: Connect directly to etserver via websockify ?token=localhost-et
    let output = '';
    const waitForOutput = (needle: string, timeoutMs = 8000): Promise<void> =>
      new Promise((resolve, reject) => {
        const check = () => {
          if (output.includes(needle)) return resolve();
          if (Date.now() > deadline) {
            return reject(
              new Error(`Timed out waiting for ${JSON.stringify(needle)}; got:\n${output}`)
            );
          }
          setTimeout(check, 50);
        };
        const deadline = Date.now() + timeoutMs;
        check();
      });

    etClient = new EtClient({
      wsUrl: `ws://127.0.0.1:${wsPort}/ws?token=localhost-et`,
      clientId,
      passkey,
      keepaliveMs: 0,
      onOutput: (bytes) => {
        output += new TextDecoder().decode(bytes);
      },
    });

    await etClient.connect();
    etClient.resize(80, 24);
    etClient.sendInput('echo "BEFORE_""DROP_OK"\n');
    await waitForOutput('BEFORE_DROP_OK');

    // Step 3: Start a delayed command, then DROP the WebSocket (simulating Chromebook lid close)
    etClient.sendInput('(sleep 0.6; echo "AFTER_LID_""REOPEN_OK") &\n');
    await new Promise((r) => setTimeout(r, 150));
    etClient.dropTransport();

    // Wait for ET to automatically reconnect and replay the missed output — NO SSH/WebAuthn
    await waitForOutput('AFTER_LID_REOPEN_OK', 10000);

    // Step 4: Verify interactive input still works after recovery
    etClient.sendInput('echo "STILL_""ALIVE_OK"\n');
    await waitForOutput('STILL_ALIVE_OK');

    // Step 5: Simulate Chrome tab discard & restore using exported ET state
    const savedState = etClient.exportState();
    etClient.sendInput('(sleep 0.4; echo "AFTER_TAB_""DISCARD_OK") &\n');
    await new Promise((r) => setTimeout(r, 100));
    const latestState = etClient.exportState();
    etClient.close();

    etClient = EtClient.fromState(latestState, {
      wsUrl: `ws://127.0.0.1:${wsPort}/ws?token=localhost-et`,
      keepaliveMs: 0,
      onOutput: (bytes) => {
        output += new TextDecoder().decode(bytes);
      },
    });
    await etClient.connect();
    await waitForOutput('AFTER_TAB_DISCARD_OK', 10000);
    assert.ok(savedState.readSeq <= latestState.readSeq);

    // Cleanly exit shell
    etClient.sendInput('exit\n');
    etClient.close();
  } catch (err) {
    if (err instanceof Error) {
      const { etLogs, wsLogs } = backend.getLogs();
      err.message += `\n--- etserver logs ---\n${etLogs}\n--- websockify logs ---\n${wsLogs}`;
    }
    throw err;
  } finally {
    ssh?.close();
    etClient?.close();
    backend.close();
  }
});
