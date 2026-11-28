import '@xterm/xterm/css/xterm.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/700.css';
import './style.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { SshClient, bootstrapEtOverSsh } from './lib/ssh-client.ts';
import { EtClient } from './lib/et-client.ts';
import {
  registerWebAuthnSshKey,
  createBrowserWebAuthnSigner,
  type WebAuthnKeyMeta,
} from './lib/webauthn-ssh.ts';
import { idbGet, idbSet, idbDelete } from './lib/idb-store.ts';

const KEY_WEBAUTHN = 'webauthn_key_meta';
const KEY_USER = 'ssh_username';
const KEY_TARGET = 'ssh_target_id';
const KEY_HOSTFP_PREFIX = 'ssh_host_fingerprint:';

interface TargetConfig {
  id: string;
  label?: string;
  sshToken: string;
  etToken: string;
  etTerminalPath?: string;
  etServerFifo?: string;
}

interface AppConfig {
  wsPath: string;
  targets: TargetConfig[];
}

const DEFAULT_CONFIG: AppConfig = {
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

function requireElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM element: #${id}`);
  return el as T;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const statusDot = requireElement<HTMLSpanElement>('status-dot');
const statusText = requireElement<HTMLSpanElement>('status-text');
const panel = requireElement<HTMLElement>('panel');
const inputTarget = requireElement<HTMLSelectElement>('input-target');
const inputUser = requireElement<HTMLInputElement>('input-user');
const inputHostFp = requireElement<HTMLInputElement>('input-hostfp');
const keyBox = requireElement<HTMLDivElement>('key-box');
const authKeysOut = requireElement<HTMLTextAreaElement>('authkeys-out');
const keyMeta = requireElement<HTMLDivElement>('key-meta');
const logBox = requireElement<HTMLPreElement>('log-box');
const btnSetup = requireElement<HTMLButtonElement>('btn-setup');
const btnConnect = requireElement<HTMLButtonElement>('btn-connect');
const btnDrop = requireElement<HTMLButtonElement>('btn-drop');
const btnReset = requireElement<HTMLButtonElement>('btn-reset');
const btnRegisterKey = requireElement<HTMLButtonElement>('btn-register-key');
const btnPanelConnect = requireElement<HTMLButtonElement>('btn-panel-connect');

function log(msg: string): void {
  const ts = new Date().toLocaleTimeString();
  logBox.textContent += `[${ts}] ${msg}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

function setStatus(state: string, text: string): void {
  statusDot.className = `dot ${state}`;
  statusText.textContent = text;
}

function wsOrigin(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}`;
}

function wsUrlForToken(wsPath: string, token: string): string {
  const base = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  return `${wsOrigin()}${base}?token=${encodeURIComponent(token)}`;
}

// Initialize xterm.js
const term = new Terminal({
  fontFamily: "'JetBrains Mono', monospace",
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
term.open(requireElement<HTMLDivElement>('terminal'));
fitAddon.fit();

let etClient: EtClient | null = null;
let appConfig: AppConfig = DEFAULT_CONFIG;

function getSelectedTarget(): TargetConfig {
  const id = inputTarget.value;
  return (
    appConfig.targets.find((t) => t.id === id) ||
    appConfig.targets[0] ||
    DEFAULT_CONFIG.targets[0]
  );
}

function populateTargets(selectedId: string | null): void {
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

async function loadHostFpForTarget(targetId: string): Promise<void> {
  const savedFp = await idbGet<string>(`${KEY_HOSTFP_PREFIX}${targetId}`);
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

const sendResize = (): void => {
  fitAddon.fit();
  if (etClient) etClient.resize(term.cols, term.rows);
};
window.addEventListener('resize', sendResize);

function showKeyMeta(meta: WebAuthnKeyMeta | null): void {
  if (!meta) return;
  keyBox.hidden = false;
  authKeysOut.value = meta.authorizedKeysLine;
  keyMeta.textContent = `RP ID: ${meta.rpId} • Credential ID: ${meta.credentialIdB64Url.slice(0, 20)}…`;
}

async function attachEtClient(client: EtClient): Promise<void> {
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

function createEtCallbacks(): Pick<
  ConstructorParameters<typeof EtClient>[0],
  'onOutput' | 'onStatus' | 'onTerminated'
> {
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
      log(
        'ET session terminated on server; re-authenticate with hardware key to start a new session.'
      );
    },
  };
}

async function connectFresh(): Promise<void> {
  const user = inputUser.value.trim();
  if (!user) {
    log('Please enter an SSH username first.');
    return;
  }
  await idbSet(KEY_USER, user);

  const keyMetaStored = await idbGet<WebAuthnKeyMeta>(KEY_WEBAUTHN);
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
    onStatus: (_s, m) => {
      setStatus('connecting', m);
      log(m);
    },
  });

  try {
    const { fingerprint } = await ssh.connect({
      expectedHostKeyFingerprint: expectedFp,
    });
    if (expectedFp) {
      await idbSet(`${KEY_HOSTFP_PREFIX}${target.id}`, expectedFp);
      log(`SSH KEX complete & host key verified (${target.id} ${fingerprint})`);
    } else {
      inputHostFp.value = fingerprint;
      await idbSet(`${KEY_HOSTFP_PREFIX}${target.id}`, fingerprint);
      log(`SSH KEX complete & pinned host key (${target.id} ${fingerprint})`);
    }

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
    const msg = errorMessage(err);
    setStatus('error', msg);
    log(`ERROR: ${msg}`);
  }
}

// Wire up UI controls
btnSetup.addEventListener('click', () => {
  panel.hidden = !panel.hidden;
});

btnConnect.addEventListener('click', () => {
  if (etClient && !etClient.closed) {
    void etClient.reconnectOnce();
  } else {
    panel.hidden = false;
  }
});

btnPanelConnect.addEventListener('click', () => {
  void connectFresh();
});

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
    const userName = inputUser.value.trim() || 'anonymoususer';
    const meta = await registerWebAuthnSshKey({
      rpId: window.location.hostname,
      userName,
    });
    await idbSet(KEY_WEBAUTHN, meta);
    showKeyMeta(meta);

    const target = getSelectedTarget();
    await idbSet(KEY_TARGET, target.id);
    const existingFp = inputHostFp.value.trim();
    if (existingFp) {
      await idbSet(`${KEY_HOSTFP_PREFIX}${target.id}`, existingFp);
      setStatus('idle', 'Key registered');
      log('Hardware WebAuthn P-256 key registered! Copy the authorized_keys line to your server.');
      return;
    }

    log('Hardware WebAuthn P-256 key registered! Retrieving server host key fingerprint…');
    const sshWsUrl = wsUrlForToken(appConfig.wsPath, target.sshToken);
    const ssh = new SshClient({
      wsUrl: sshWsUrl,
      onStatus: (_s, m) => {
        setStatus('connecting', m);
        log(m);
      },
    });
    try {
      const fingerprint = await ssh.fetchHostKeyFingerprint();
      await idbSet(`${KEY_HOSTFP_PREFIX}${target.id}`, fingerprint);
      inputHostFp.value = fingerprint;
      setStatus('idle', 'Key registered & host key pinned');
      log(`Pinned SSH host key for ${target.id}: ${fingerprint}`);
      log('Copy the authorized_keys line to your server and verify the pinned host key fingerprint.');
    } catch (fpErr) {
      const msg = `Key registered, but failed to retrieve SSH host key fingerprint for ${target.id}: ${errorMessage(fpErr)}`;
      setStatus('error', msg);
      log(`ERROR: ${msg}`);
    }
  } catch (err) {
    const msg = `Registration failed: ${errorMessage(err)}`;
    setStatus('error', msg);
    log(msg);
  }
});

// Boot
void (async () => {
  navigator.storage?.persist?.().catch(() => {});
  try {
    const resp = await fetch('/config.json');
    if (resp.ok) {
      const cfg = (await resp.json()) as Partial<AppConfig>;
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

  const savedTarget = await idbGet<string>(KEY_TARGET);
  populateTargets(savedTarget);
  await loadHostFpForTarget(getSelectedTarget().id);

  const savedUser = await idbGet<string>(KEY_USER);
  if (savedUser) inputUser.value = savedUser;
  const savedKey = await idbGet<WebAuthnKeyMeta>(KEY_WEBAUTHN);
  if (savedKey) showKeyMeta(savedKey);

  // Purge any legacy persisted ET session key from IndexedDB
  idbDelete('et_session_state').catch(() => {});
})();
