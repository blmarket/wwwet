import { Terminal } from '/vendor/xterm/xterm.mjs';
import { FitAddon } from '/vendor/xterm/addon-fit.mjs';
import { WebLinksAddon } from '/vendor/xterm/addon-web-links.mjs';
import { Unicode11Addon } from '/vendor/xterm/addon-unicode11.mjs';
import { SshClient, bootstrapEtOverSsh } from '/lib/ssh-client.js';
import { EtClient } from '/lib/et-client.js';
import {
  registerWebAuthnSshKey,
  createBrowserWebAuthnSigner,
} from '/lib/webauthn-ssh.js';
import { idbGet, idbSet, idbDelete } from '/lib/idb-store.js';

const KEY_WEBAUTHN = 'webauthn_key_meta';
const KEY_USER = 'ssh_username';
const KEY_TARGET = 'ssh_target_id';
const KEY_HOSTFP_PREFIX = 'ssh_host_fingerprint:';

const DEFAULT_CONFIG = {
  wsPath: '/ws',
  targets: [
    {
      id: 'localhost',
      label: 'localhost',
      sshToken: 'localhost-ssh',
      etToken: 'localhost-et',
      etTerminalPath: 'etterminal',
      etServerFifo: '',
    },
  ],
};

const $ = (id) => document.getElementById(id);
const statusDot = $('status-dot');
const statusText = $('status-text');
const panel = $('panel');
const inputTarget = $('input-target');
const inputUser = $('input-user');
const inputHostFp = $('input-hostfp');
const keyBox = $('key-box');
const authKeysOut = $('authkeys-out');
const keyMeta = $('key-meta');
const logBox = $('log-box');
const btnSetup = $('btn-setup');
const btnConnect = $('btn-connect');
const btnDrop = $('btn-drop');
const btnReset = $('btn-reset');
const btnRegisterKey = $('btn-register-key');
const btnPanelConnect = $('btn-panel-connect');

function log(msg) {
  const ts = new Date().toLocaleTimeString();
  logBox.textContent += `[${ts}] ${msg}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

function setStatus(state, text) {
  statusDot.className = `dot ${state}`;
  statusText.textContent = text;
}

function wsOrigin() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}`;
}

function wsUrlForToken(wsPath, token) {
  const base = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  return `${wsOrigin()}${base}?token=${encodeURIComponent(token)}`;
}

// Initialize xterm.js
const term = new Terminal({
  fontFamily: "'JetBrainsMono', monospace",
  fontSize: 14,
  cursorBlink: true,
  allowProposedApi: true,
  theme: {
    background: '#0d1117',
    foreground: '#e6edf3',
  },
});
const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.loadAddon(new WebLinksAddon());
const unicode11 = new Unicode11Addon();
term.loadAddon(unicode11);
term.unicode.activeVersion = '11';
term.open($('terminal'));
fitAddon.fit();

let etClient = null;
let appConfig = DEFAULT_CONFIG;

function getSelectedTarget() {
  const id = inputTarget.value;
  return (
    appConfig.targets.find((t) => t.id === id) ||
    appConfig.targets[0] ||
    DEFAULT_CONFIG.targets[0]
  );
}

function populateTargets(selectedId) {
  inputTarget.innerHTML = '';
  for (const t of appConfig.targets) {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.label || t.id;
    inputTarget.appendChild(opt);
  }
  if (selectedId && appConfig.targets.some((t) => t.id === selectedId)) {
    inputTarget.value = selectedId;
  }
}

async function loadHostFpForTarget(targetId) {
  const savedFp = await idbGet(`${KEY_HOSTFP_PREFIX}${targetId}`);
  inputHostFp.value = savedFp || '';
}

inputTarget.addEventListener('change', async () => {
  const t = getSelectedTarget();
  await idbSet(KEY_TARGET, t.id);
  await loadHostFpForTarget(t.id);
});

term.onData((data) => {
  if (etClient) etClient.sendInput(data);
});

const sendResize = () => {
  fitAddon.fit();
  if (etClient) etClient.resize(term.cols, term.rows);
};
window.addEventListener('resize', sendResize);

function showKeyMeta(meta) {
  if (!meta) return;
  keyBox.hidden = false;
  authKeysOut.value = meta.authorizedKeysLine;
  keyMeta.textContent = `RP ID: ${meta.rpId} • Credential ID: ${meta.credentialIdB64Url.slice(0, 20)}…`;
}

async function attachEtClient(client) {
  if (etClient) etClient.close();
  etClient = client;
  panel.hidden = true;
  btnDrop.hidden = false;
  btnReset.hidden = false;
  await client.connect();
  fitAddon.fit();
  client.resize(term.cols, term.rows);
  term.focus();
}

function createEtCallbacks() {
  return {
    onOutput: (bytes) => term.write(bytes),
    onStatus: (state, msg) => {
      setStatus(state, msg);
      log(msg);
    },
    onTerminated: () => {
      etClient = null;
      btnDrop.hidden = true;
      btnReset.hidden = true;
      panel.hidden = false;
      log('ET session terminated on server; re-authenticate with hardware key to start a new session.');
    },
  };
}

async function connectFresh() {
  const user = inputUser.value.trim();
  if (!user) {
    log('Please enter an SSH username first.');
    return;
  }
  await idbSet(KEY_USER, user);

  const keyMetaStored = await idbGet(KEY_WEBAUTHN);
  if (!keyMetaStored) {
    log('No hardware WebAuthn key registered yet. Click "Register Hardware WebAuthn Key" first.');
    return;
  }

  const target = getSelectedTarget();
  await idbSet(KEY_TARGET, target.id);

  const expectedFp = inputHostFp.value.trim() || undefined;
  const sshWsUrl = wsUrlForToken(appConfig.wsPath, target.sshToken);
  const etWsUrl = wsUrlForToken(appConfig.wsPath, target.etToken);

  const ssh = new SshClient({
    wsUrl: sshWsUrl,
    onStatus: (s, m) => {
      setStatus('connecting', m);
      log(m);
    },
  });

  try {
    const { fingerprint } = await ssh.connect({
      expectedHostKeyFingerprint: expectedFp,
      onHostKey: async ({ fingerprint: fp }) => {
        if (!expectedFp) {
          inputHostFp.value = fp;
          await idbSet(`${KEY_HOSTFP_PREFIX}${target.id}`, fp);
          log(`Pinned SSH host key for ${target.id} (TOFU): ${fp}`);
        }
        return true;
      },
    });
    log(`SSH KEX complete (${target.id} ${fingerprint})`);

    const signer = createBrowserWebAuthnSigner(keyMetaStored);
    await ssh.authenticatePublicKey(user, signer);
    log('Hardware WebAuthn SSH authentication succeeded!');

    const { clientId, passkey } = await bootstrapEtOverSsh(ssh, {
      etTerminalPath: target.etTerminalPath || 'etterminal',
      serverFifo: target.etServerFifo || '',
    });
    ssh.close();
    log(`Bootstrapped ET session ${clientId} on ${target.id}; SSH closed.`);

    const client = new EtClient({
      wsUrl: etWsUrl,
      clientId,
      passkey,
      ...createEtCallbacks(),
    });
    await attachEtClient(client);
  } catch (err) {
    ssh.close();
    setStatus('error', err.message);
    log(`ERROR: ${err.message}`);
  }
}

// Wire up UI controls
btnSetup.addEventListener('click', () => {
  panel.hidden = !panel.hidden;
});

btnConnect.addEventListener('click', () => {
  if (etClient && !etClient.closed) {
    etClient.reconnectOnce();
  } else {
    panel.hidden = false;
  }
});

btnPanelConnect.addEventListener('click', connectFresh);

btnDrop.addEventListener('click', () => {
  if (etClient) {
    log('Forcing WebSocket drop to test ET silent recovery…');
    etClient.dropTransport();
  }
});

btnReset.addEventListener('click', () => {
  if (etClient) {
    etClient.close();
    etClient = null;
  }
  btnDrop.hidden = true;
  btnReset.hidden = true;
  panel.hidden = false;
  setStatus('idle', 'Disconnected ET session');
  log('Disconnected ET session.');
});

btnRegisterKey.addEventListener('click', async () => {
  try {
    const userName = inputUser.value.trim() || 'blmarket';
    const meta = await registerWebAuthnSshKey({
      rpId: window.location.hostname,
      userName,
    });
    await idbSet(KEY_WEBAUTHN, meta);
    showKeyMeta(meta);
    log('Hardware WebAuthn P-256 key registered! Copy the authorized_keys line to your server.');
  } catch (err) {
    log(`Registration failed: ${err.message}`);
  }
});

// Boot
(async () => {
  navigator.storage?.persist?.().catch(() => {});
  try {
    const resp = await fetch('/config.json');
    if (resp.ok) {
      const cfg = await resp.json();
      if (Array.isArray(cfg.targets) && cfg.targets.length > 0) {
        appConfig = {
          wsPath: cfg.wsPath || DEFAULT_CONFIG.wsPath,
          targets: cfg.targets,
        };
      }
    }
  } catch {
    // fall back to DEFAULT_CONFIG
  }

  const savedTarget = await idbGet(KEY_TARGET);
  populateTargets(savedTarget);
  await loadHostFpForTarget(getSelectedTarget().id);

  const savedUser = await idbGet(KEY_USER);
  if (savedUser) inputUser.value = savedUser;
  const savedKey = await idbGet(KEY_WEBAUTHN);
  if (savedKey) showKeyMeta(savedKey);

  // Purge any legacy persisted ET session key from IndexedDB
  idbDelete('et_session_state').catch(() => {});
})();
