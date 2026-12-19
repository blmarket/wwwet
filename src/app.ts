import '@xterm/xterm/css/xterm.css';
import './style.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { ImageAddon } from '@xterm/addon-image';
import { SshClient, bootstrapEtOverSsh } from './lib/ssh-client.ts';
import { EtClient } from './lib/et-client.ts';
import {
  registerWebAuthnSshKey,
  createBrowserWebAuthnSigner,
  type WebAuthnKeyMeta,
} from './lib/webauthn-ssh.ts';
import {
  getTargetState,
  saveTargetState,
  getPref,
  setPref,
} from './lib/idb-store.ts';
import { checkWebsockify, type WebsockifyCheckResult } from './lib/websockify-check.ts';
import { checkCapabilities, type CapabilityCheckResult } from './lib/capability-check.ts';
import { bindVisualViewport } from './lib/viewport.ts';
import { bindTwoFingerTap, TouchSwipeAddon } from './lib/touch-swipe.ts';

const DEFAULT_FONT_SIZE = 14;
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 28;
const TERMINAL_FONT_FAMILY = "'Fira Code', monospace";
const DEFAULT_TITLE = document.title;

interface TargetConfig {
  id: string;
  label?: string;
  user?: string;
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

const terminalEl = requireElement<HTMLDivElement>('terminal');
const sessionHud = requireElement<HTMLDivElement>('session-hud');
const hudTrigger = requireElement<HTMLButtonElement>('hud-trigger');
const hudPillText = requireElement<HTMLSpanElement>('hud-pill-text');
const hudPopover = requireElement<HTMLDivElement>('hud-popover');
const hudSession = requireElement<HTMLDivElement>('hud-session');
const statusDot = requireElement<HTMLSpanElement>('status-dot');
const statusText = requireElement<HTMLDivElement>('status-text');
const panel = requireElement<HTMLElement>('panel');
const inputTarget = requireElement<HTMLSelectElement>('input-target');
const inputUser = requireElement<HTMLInputElement>('input-user');
const inputHostFp = requireElement<HTMLInputElement>('input-hostfp');
const keyBox = requireElement<HTMLDivElement>('key-box');
const btnCopyKey = requireElement<HTMLButtonElement>('btn-copy-key');
const authKeysOut = requireElement<HTMLTextAreaElement>('authkeys-out');
const keyMeta = requireElement<HTMLDivElement>('key-meta');
const logBox = requireElement<HTMLPreElement>('log-box');
const btnFontDec = requireElement<HTMLButtonElement>('btn-font-dec');
const btnFontReset = requireElement<HTMLButtonElement>('btn-font-reset');
const btnFontInc = requireElement<HTMLButtonElement>('btn-font-inc');
const btnFullscreen = requireElement<HTMLButtonElement>('btn-fullscreen');
const btnDisconnect = requireElement<HTMLButtonElement>('btn-disconnect');
const btnRegisterKey = requireElement<HTMLButtonElement>('btn-register-key');
const btnPanelConnect = requireElement<HTMLButtonElement>('btn-panel-connect');
const wsErrorBanner = requireElement<HTMLDivElement>('ws-error-banner');
const wsErrorTitle = requireElement<HTMLElement>('ws-error-title');
const wsErrorList = requireElement<HTMLUListElement>('ws-error-list');
const wsErrorHint = requireElement<HTMLParagraphElement>('ws-error-hint');
const btnRecheckWs = requireElement<HTMLButtonElement>('btn-recheck-ws');
const capabilityWarningBanner = requireElement<HTMLDivElement>('capability-warning-banner');
const capabilityWarningTitle = requireElement<HTMLElement>('capability-warning-title');
const capabilityWarningList = requireElement<HTMLUListElement>('capability-warning-list');
const capabilityWarningHint = requireElement<HTMLParagraphElement>('capability-warning-hint');
const btnDismissCapabilityWarning = requireElement<HTMLButtonElement>(
  'btn-dismiss-capability-warning'
);
const hudCapabilityWarning = requireElement<HTMLDivElement>('hud-capability-warning');

let activeSessionLabel = '';

function log(msg: string): void {
  const ts = new Date().toLocaleTimeString();
  logBox.textContent += `[${ts}] ${msg}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

function setStatus(state: string, text: string): void {
  statusDot.className = `dot ${state}`;
  statusText.textContent = text;
  hudPillText.textContent = text;
  const isAlert = state === 'reconnecting' || state === 'error' || state === 'terminated';
  sessionHud.classList.toggle('alert', isAlert);

  if (activeSessionLabel) {
    const prefix = state === 'reconnecting' ? '⟳ ' : state === 'error' ? '⚠ ' : '';
    document.title = `${prefix}${activeSessionLabel} — wwwet`;
  } else {
    document.title = DEFAULT_TITLE;
  }
}

function setPopoverOpen(open: boolean): void {
  hudPopover.hidden = !open;
  sessionHud.classList.toggle('open', open);
  hudTrigger.setAttribute('aria-expanded', String(open));
  terminalEl.inert = open;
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
  fontFamily: TERMINAL_FONT_FAMILY,
  fontSize: DEFAULT_FONT_SIZE,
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
term.open(terminalEl);
const touchSwipe = new TouchSwipeAddon();
term.loadAddon(touchSwipe);
fitAddon.fit();

let imageAddonLoaded = false;

function enableImageAddon(): void {
  if (imageAddonLoaded) return;
  const imageAddon = new ImageAddon({
    enableSizeReports: true,
    sixelSupport: true,
    iipSupport: true,
    kittySupport: true,
  });
  term.loadAddon(imageAddon);
  imageAddonLoaded = true;
}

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

let copyFeedbackTimer: number | null = null;

function resetCopyButton(): void {
  if (copyFeedbackTimer !== null) {
    window.clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = null;
  }
  btnCopyKey.textContent = 'Copy';
  btnCopyKey.classList.remove('copied');
}

async function copyTextToClipboard(
  text: string,
  fallbackEl: HTMLTextAreaElement
): Promise<boolean> {
  if (!text) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to execCommand fallback
    }
  }
  const wasReadOnly = fallbackEl.readOnly;
  try {
    fallbackEl.readOnly = false;
    fallbackEl.focus({ preventScroll: true });
    fallbackEl.select();
    fallbackEl.setSelectionRange(0, text.length);
    const copied = document.execCommand('copy');
    if (copied) {
      fallbackEl.blur();
    }
    return copied;
  } catch {
    return false;
  } finally {
    fallbackEl.readOnly = wasReadOnly;
  }
}

function showKeyMeta(meta: WebAuthnKeyMeta | null): void {
  resetCopyButton();
  if (!meta) {
    keyBox.hidden = true;
    keyMeta.hidden = true;
    authKeysOut.value = '';
    keyMeta.textContent = '';
    return;
  }
  keyBox.hidden = false;
  keyMeta.hidden = false;
  authKeysOut.value = meta.authorizedKeysLine;
  keyMeta.textContent = `RP ID: ${meta.rpId} • Credential ID: ${meta.credentialIdB64Url.slice(0, 20)}…`;
}

async function loadTargetConfig(target: TargetConfig): Promise<void> {
  const state = await getTargetState(target.id);
  inputUser.value = state?.username ?? target.user ?? '';
  inputHostFp.value = state?.hostKeyFingerprint ?? '';
}

let wsCheckSeq = 0;

function renderWebsockifyCheck(result: WebsockifyCheckResult): void {
  if (result.ok) {
    wsErrorBanner.hidden = true;
    wsErrorList.innerHTML = '';
    wsErrorHint.textContent = '';
    return;
  }

  wsErrorTitle.textContent = result.title;
  wsErrorList.innerHTML = '';
  for (const err of result.errors) {
    const li = document.createElement('li');
    li.textContent = err;
    wsErrorList.appendChild(li);
  }
  wsErrorHint.textContent = result.hint;
  wsErrorBanner.hidden = false;
}

async function runWebsockifyCheck(): Promise<void> {
  const seq = ++wsCheckSeq;
  btnRecheckWs.disabled = true;
  btnRecheckWs.textContent = 'Checking…';

  const target = getSelectedTarget();
  const result = await checkWebsockify({
    wsOrigin: wsOrigin(),
    wsPath: appConfig.wsPath,
    target,
    protocol: window.location.protocol,
  });

  if (seq !== wsCheckSeq) return;

  btnRecheckWs.disabled = false;
  btnRecheckWs.textContent = 'Retry';
  renderWebsockifyCheck(result);

  if (!result.ok) {
    log(`Websockify check failed for ${target.label || target.id}: ${result.errors.join(' | ')}`);
  }
}

function renderCapabilityCheck(result: CapabilityCheckResult): void {
  if (result.ok) {
    capabilityWarningBanner.hidden = true;
    capabilityWarningList.innerHTML = '';
    capabilityWarningHint.textContent = '';
    hudCapabilityWarning.hidden = true;
    hudCapabilityWarning.textContent = '';
    return;
  }

  capabilityWarningTitle.textContent = result.title;
  capabilityWarningList.innerHTML = '';
  for (const warn of result.warnings) {
    const li = document.createElement('li');
    li.textContent = warn.message;
    capabilityWarningList.appendChild(li);
  }
  capabilityWarningHint.textContent = result.hint;
  capabilityWarningBanner.hidden = false;

  hudCapabilityWarning.textContent = `${result.title}. ${result.hint}`;
  hudCapabilityWarning.hidden = false;
}

btnDismissCapabilityWarning.addEventListener('click', () => {
  capabilityWarningBanner.hidden = true;
});

inputTarget.addEventListener('change', async () => {
  const t = getSelectedTarget();
  await setPref('lastTargetId', t.id);
  await loadTargetConfig(t);
  void runWebsockifyCheck();
});

inputUser.addEventListener('change', async () => {
  const t = getSelectedTarget();
  await saveTargetState(t.id, { username: inputUser.value.trim() || undefined });
});

inputHostFp.addEventListener('change', async () => {
  const t = getSelectedTarget();
  await saveTargetState(t.id, { hostKeyFingerprint: inputHostFp.value.trim() || undefined });
});

btnRecheckWs.addEventListener('click', () => {
  void runWebsockifyCheck();
});

btnCopyKey.addEventListener('click', async () => {
  const text = authKeysOut.value.trim();
  if (!text) return;
  const ok = await copyTextToClipboard(text, authKeysOut);
  if (ok) {
    resetCopyButton();
    btnCopyKey.textContent = 'Copied!';
    btnCopyKey.classList.add('copied');
    log('Copied public key to clipboard.');
    copyFeedbackTimer = window.setTimeout(() => {
      resetCopyButton();
    }, 2000);
  } else {
    authKeysOut.focus({ preventScroll: true });
    authKeysOut.select();
    authKeysOut.setSelectionRange(0, authKeysOut.value.length);
    log('Could not copy automatically; public key selected for manual copy.');
  }
});

authKeysOut.addEventListener('click', () => {
  if (!authKeysOut.value) return;
  authKeysOut.select();
  authKeysOut.setSelectionRange(0, authKeysOut.value.length);
});

term.onData((data) => {
  if (etClient) etClient.sendInput(data);
});

function sendBinary(data: string): void {
  // xterm encodes each legacy mouse byte as one character.
  etClient?.sendInput(Uint8Array.from(data, (char) => char.charCodeAt(0)));
}

term.onBinary(sendBinary);
touchSwipe.onBinary(sendBinary);

let lastSentCols = 0;
let lastSentRows = 0;

const sendResize = (force = false): void => {
  fitAddon.fit();
  if (etClient && (force || term.cols !== lastSentCols || term.rows !== lastSentRows)) {
    lastSentCols = term.cols;
    lastSentRows = term.rows;
    etClient.resize(term.cols, term.rows);
  }
};
// Programmatic focus after connecting does not necessarily open the iPad
// keyboard. Remember gesture requests for floating keyboards without an inset.
let keyboardRequested = false;
const keyboardOpen = () => document.documentElement.classList.contains('keyboard-open');
term.textarea?.addEventListener('blur', () => { keyboardRequested = false; });
bindTwoFingerTap(terminalEl, () => {
  if (!etClient || terminalEl.inert) return;
  const hide = keyboardOpen() || keyboardRequested;
  // Re-focus synchronously within the touch gesture, even if already focused.
  term.blur();
  if (!hide) {
    term.focus();
    keyboardRequested = true;
  }
});
bindVisualViewport(() => {
  if (keyboardOpen()) keyboardRequested = false;
  sendResize();
});
sendResize();

let currentFontSize = DEFAULT_FONT_SIZE;

function applyFontSize(size: number, persist = true): void {
  const clamped = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, size));
  currentFontSize = clamped;
  term.options.fontSize = clamped;
  btnFontReset.textContent = `${clamped}px`;
  sendResize();
  if (persist) {
    void setPref('terminalFontSize', clamped);
  }
}

function refreshTerminalFont(): void {
  // Force xterm.js to re-measure character metrics and clear cached glyphs once
  // Fira Code finishes loading (prevents fallback monospace in cold-started PWAs).
  term.options.fontFamily = 'monospace';
  term.options.fontFamily = TERMINAL_FONT_FAMILY;
  term.clearTextureAtlas();
  sendResize();
  term.refresh(0, Math.max(0, term.rows - 1));
}

function updateFullscreenLabel(): void {
  btnFullscreen.textContent = document.fullscreenElement ? 'Exit Fullscreen' : 'Fullscreen';
}

async function attachEtClient(client: EtClient, sessionLabel: string): Promise<void> {
  if (etClient) etClient.close();
  etClient = client;
  activeSessionLabel = sessionLabel;
  hudSession.textContent = sessionLabel;
  panel.hidden = true;
  sessionHud.hidden = false;
  setPopoverOpen(false);
  try {
    await client.connect();
  } catch (err) {
    client.close();
    if (etClient === client) {
      etClient = null;
      detachEtClient();
    }
    throw err;
  }
  sendResize(true);
  term.focus();
}

function detachEtClient(): void {
  activeSessionLabel = '';
  lastSentCols = 0;
  lastSentRows = 0;
  setPopoverOpen(false);
  sessionHud.hidden = true;
  panel.hidden = false;
  term.blur();
  term.reset();
  document.title = DEFAULT_TITLE;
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
      detachEtClient();
      log(
        'ET session terminated on server; re-authenticate with hardware key to start a new session.'
      );
    },
  };
}

async function connectFresh(): Promise<void> {
  const target = getSelectedTarget();
  const user = inputUser.value.trim();
  if (!user) {
    log('Please enter an SSH username first.');
    return;
  }

  const keyMetaStored = await getPref('webauthnKey');
  if (!keyMetaStored) {
    log('No hardware WebAuthn key registered yet. Click "Register Hardware WebAuthn Key" first.');
    return;
  }

  await setPref('lastTargetId', target.id);
  await saveTargetState(target.id, { username: user });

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
      await saveTargetState(target.id, { hostKeyFingerprint: expectedFp });
      log(`SSH KEX complete & host key verified (${target.id} ${fingerprint})`);
    } else {
      inputHostFp.value = fingerprint;
      await saveTargetState(target.id, { hostKeyFingerprint: fingerprint });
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
    const sessionLabel = `${user}@${target.label || target.id}`;
    await attachEtClient(client, sessionLabel);
    wsErrorBanner.hidden = true;
  } catch (err) {
    ssh.close();
    const msg = errorMessage(err);
    setStatus('error', msg);
    log(`ERROR: ${msg}`);
    void runWebsockifyCheck();
  }
}

// Wire up UI controls
hudTrigger.addEventListener('click', () => {
  setPopoverOpen(Boolean(hudPopover.hidden));
});

document.addEventListener('click', (ev) => {
  if (!hudPopover.hidden && !sessionHud.contains(ev.target as Node)) {
    setPopoverOpen(false);
  }
});

window.addEventListener('online', () => {
  etClient?.retryNow();
});

btnFontDec.addEventListener('click', () => applyFontSize(currentFontSize - 1));
btnFontReset.addEventListener('click', () => applyFontSize(DEFAULT_FONT_SIZE));
btnFontInc.addEventListener('click', () => applyFontSize(currentFontSize + 1));

btnFullscreen.addEventListener('click', () => {
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
  } else {
    void document.documentElement.requestFullscreen?.().catch(() => {});
  }
  setPopoverOpen(false);
});
document.addEventListener('fullscreenchange', () => {
  updateFullscreenLabel();
  sendResize();
});

btnPanelConnect.addEventListener('click', () => {
  void connectFresh();
});

btnDisconnect.addEventListener('click', () => {
  if (etClient) {
    etClient.close();
    etClient = null;
  }
  detachEtClient();
  setStatus('idle', 'Disconnected ET session');
  log('Disconnected ET session.');
});

btnRegisterKey.addEventListener('click', async () => {
  try {
    const meta = await registerWebAuthnSshKey({
      rpId: window.location.hostname,
      userName: 'wwwet',
    });
    await setPref('webauthnKey', meta);
    showKeyMeta(meta);
    setStatus('idle', 'Key registered');
    log(
      'Hardware WebAuthn P-256 key registered! Copy the authorized_keys line to your target servers.'
    );
  } catch (err) {
    const msg = `Registration failed: ${errorMessage(err)}`;
    setStatus('error', msg);
    log(msg);
  }
});

// Boot
void (async () => {
  navigator.storage?.persist?.().catch(() => {});
  const capabilityCheckPromise = checkCapabilities();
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

  const capabilities = await capabilityCheckPromise;
  if (capabilities.imageDisplaySupported) {
    enableImageAddon();
  }
  renderCapabilityCheck(capabilities);
  if (!capabilities.ok) {
    log(
      `WARNING: ${capabilities.warnings.map((w) => w.message).join(' ')} ${capabilities.hint}`
    );
  }

  const savedKey = await getPref('webauthnKey');
  showKeyMeta(savedKey);

  const savedTarget = await getPref('lastTargetId');
  populateTargets(savedTarget);
  await loadTargetConfig(getSelectedTarget());
  void runWebsockifyCheck();

  const savedFontSize = await getPref('terminalFontSize');
  if (typeof savedFontSize === 'number') {
    applyFontSize(savedFontSize, false);
  }
  if ('fonts' in document) {
    const loadFonts = Promise.allSettled([
      document.fonts.load(`400 ${currentFontSize}px 'Fira Code'`),
      document.fonts.load(`700 ${currentFontSize}px 'Fira Code'`),
    ]);
    void loadFonts.then(() => {
      refreshTerminalFont();
    });
    document.fonts.addEventListener('loadingdone', () => {
      refreshTerminalFont();
    });
  }
  updateFullscreenLabel();
})();
