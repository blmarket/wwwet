import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  DIST_DIR,
  ensureDistBuilt,
  findBin,
  findChromium,
  getFreePort,
  killProcessGroup,
  waitForCondition,
  waitForPort,
} from './e2e-utils.ts';
import { launchChromium, type CdpClient, type ChromiumSession } from './chromium-cdp.ts';

export interface EtBackendBins {
  etserverBin: string;
  sshdBin: string;
  standaloneBin: string | null;
  websockifyBin: string | null;
}

export function findEtBackendBins(): EtBackendBins | null {
  const etserverBin = findBin('etserver', 'nixpkgs#eternal-terminal');
  const standaloneBin = findBin('wwwet-standalone', '.#standalone', 'WWWET_STANDALONE');
  const websockifyBin = standaloneBin
    ? null
    : findBin('websockify', 'nixpkgs#python3Packages.websockify');
  const sshdBin = findBin('sshd');

  if (!etserverBin || !sshdBin || (!standaloneBin && !websockifyBin)) {
    return null;
  }
  return { etserverBin, sshdBin, standaloneBin, websockifyBin };
}

export interface StartEtBackendOptions {
  bins?: EtBackendBins;
  tmpPrefix?: string;
  /** Serve built dist/ directly instead of creating a webDir with a generated test config.json. */
  useDistDirectly?: boolean;
  initialAuthorizedKeys?: string;
}

export interface EtBackend {
  tmpDir: string;
  etBinDir: string;
  serverFifo: string;
  hostKeyPath: string;
  authKeysPath: string;
  sshdPort: number;
  etPort: number;
  wsPort: number;
  setAuthorizedKeys(content: string): void;
  getLogs(): { etLogs: string; wsLogs: string };
  close(): void;
}

export async function startEtBackend(options: StartEtBackendOptions = {}): Promise<EtBackend> {
  ensureDistBuilt();

  const bins = options.bins ?? findEtBackendBins();
  if (!bins) {
    throw new Error('sshd, eternal-terminal, or wwwet-standalone/websockify not available');
  }

  const etBinDir = path.dirname(bins.etserverBin);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), options.tmpPrefix ?? 'wwwet-e2e-'));
  const logDir = path.join(tmpDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  const sshdPort = await getFreePort();
  const etPort = await getFreePort();
  const wsPort = await getFreePort();

  const serverFifo = path.join(tmpDir, 'etserver.idpasskey.fifo');
  const hostKeyPath = path.join(tmpDir, 'ssh_host_ed25519_key');
  const authKeysPath = path.join(tmpDir, 'authorized_keys');
  const sshdConfigPath = path.join(tmpDir, 'sshd_config');
  const targetsPath = path.join(tmpDir, 'targets.conf');

  let webRoot = DIST_DIR;
  if (!options.useDistDirectly) {
    webRoot = path.join(tmpDir, 'web');
    fs.mkdirSync(webRoot, { recursive: true });
    for (const entry of fs.readdirSync(DIST_DIR)) {
      if (entry === 'config.json') continue;
      fs.symlinkSync(path.join(DIST_DIR, entry), path.join(webRoot, entry));
    }
    fs.writeFileSync(
      path.join(webRoot, 'config.json'),
      JSON.stringify(
        {
          wsPath: '/ws',
          targets: [
            {
              id: 'localhost',
              label: 'localhost',
              user: os.userInfo().username,
              sshToken: 'localhost-ssh',
              etToken: 'localhost-et',
              etTerminalPath: path.join(etBinDir, 'etterminal'),
              etServerFifo: serverFifo,
            },
          ],
        },
        null,
        2
      )
    );
  }

  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', hostKeyPath], { stdio: 'ignore' });
  fs.writeFileSync(authKeysPath, options.initialAuthorizedKeys ?? '', { mode: 0o600 });

  fs.writeFileSync(
    sshdConfigPath,
    [
      `Port ${sshdPort}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKeyPath}`,
      `AuthorizedKeysFile ${authKeysPath}`,
      'StrictModes no',
      'PubkeyAuthentication yes',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'UsePAM no',
      'PidFile none',
    ].join('\n') + '\n'
  );

  fs.writeFileSync(
    targetsPath,
    `localhost-ssh: 127.0.0.1:${sshdPort}\nlocalhost-et: 127.0.0.1:${etPort}\n`
  );

  const sshdProc = spawn(bins.sshdBin, ['-D', '-e', '-f', sshdConfigPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  const etserverProc = spawn(
    bins.etserverBin,
    [
      '--port',
      String(etPort),
      '--bind_ip',
      '127.0.0.1',
      '--serverfifo',
      serverFifo,
      '--logdir',
      logDir,
      '--verbose',
      '1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true }
  );

  const serverProc: ChildProcess = bins.standaloneBin
    ? spawn(
        bins.standaloneBin,
        [
          '--listen',
          `127.0.0.1:${wsPort}`,
          '--web',
          webRoot,
          '--target-config',
          targetsPath,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], detached: true }
      )
    : spawn(
        bins.websockifyBin!,
        [
          '--web',
          webRoot,
          '--file-only',
          '--token-plugin',
          'TokenFile',
          '--token-source',
          targetsPath,
          `127.0.0.1:${wsPort}`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], detached: true }
      );

  let etLogs = '';
  let wsLogs = '';
  etserverProc.stderr?.on('data', (d: Buffer) => (etLogs += d.toString()));
  etserverProc.stdout?.on('data', (d: Buffer) => (etLogs += d.toString()));
  serverProc.stderr?.on('data', (d: Buffer) => (wsLogs += d.toString()));
  serverProc.stdout?.on('data', (d: Buffer) => (wsLogs += d.toString()));

  const close = (): void => {
    for (const proc of [serverProc, sshdProc, etserverProc]) {
      killProcessGroup(proc);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  try {
    await waitForPort(sshdPort);
    await waitForPort(etPort);
    await waitForPort(wsPort);
  } catch (err) {
    close();
    throw err;
  }

  return {
    tmpDir,
    etBinDir,
    serverFifo,
    hostKeyPath,
    authKeysPath,
    sshdPort,
    etPort,
    wsPort,
    setAuthorizedKeys(content: string): void {
      fs.writeFileSync(authKeysPath, content, { mode: 0o600 });
    },
    getLogs(): { etLogs: string; wsLogs: string } {
      return { etLogs, wsLogs };
    },
    close,
  };
}

export interface BrowserEtSessionOptions {
  tmpPrefix?: string;
  viewport: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean };
  touchEmulation?: boolean | { maxTouchPoints?: number };
  waitForFonts?: boolean;
}

export interface BrowserEtSession {
  backend: EtBackend;
  browser: ChromiumSession;
  cdp: CdpClient;
  tmpDir: string;
  runShellCommand(cmd: string): Promise<void>;
  appendDiagnostics(err: unknown): Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts the full stack (sshd + etserver + standalone/websockify + headless Chromium),
 * registers a virtual WebAuthn key through the UI, authorizes it in sshd, and connects
 * to a live ET session. Returns `null` if required system binaries are unavailable.
 */
export async function startBrowserEtSession(
  options: BrowserEtSessionOptions
): Promise<BrowserEtSession | null> {
  const chromiumBin = findChromium();
  const bins = findEtBackendBins();
  if (!chromiumBin || !bins) {
    return null;
  }

  const backend = await startEtBackend({
    bins,
    tmpPrefix: options.tmpPrefix,
    useDistDirectly: false,
  });

  let browser: ChromiumSession | null = null;
  const close = async (): Promise<void> => {
    if (browser) {
      await browser.close();
    }
    backend.close();
  };

  try {
    browser = await launchChromium({
      chromiumBin,
      viewport: options.viewport,
      touchEmulation: options.touchEmulation,
      webAuthn: true,
      hideScrollbars: true,
      userDataDir: path.join(backend.tmpDir, 'chrome-profile'),
    });
    const { cdp } = browser;

    // Use localhost (not 127.0.0.1) so WebAuthn rpId is a valid domain in a secure context
    await cdp.send('Page.navigate', { url: `http://localhost:${backend.wsPort}/` });

    await waitForCondition(async () => {
      if (options.waitForFonts) {
        return cdp.evaluate<boolean>(`(async () => {
          const btn = document.getElementById('btn-register-key');
          const userInput = document.getElementById('input-user');
          if (!btn || !userInput || !userInput.value) return false;
          if (document.fonts) {
            await document.fonts.ready;
            if (!document.fonts.check("400 14px 'Fira Code'")) return false;
            if (!document.fonts.check("700 14px 'Fira Code'")) return false;
          }
          return true;
        })()`);
      }
      return cdp.evaluate<boolean>(`(() => {
        const btn = document.getElementById('btn-register-key');
        const userInput = document.getElementById('input-user');
        return Boolean(btn && userInput && userInput.value);
      })()`);
    });

    // 1. Register hardware WebAuthn key through the UI and authorize it in sshd
    await cdp.evaluate<void>(`document.getElementById('btn-register-key').click()`);
    const authorizedKeyLine = await waitForCondition(async () => {
      const val = await cdp.evaluate<string>(
        `document.getElementById('authkeys-out')?.value?.trim() || ''`
      );
      return val.startsWith('sk-ecdsa-sha2-nistp256@openssh.com ') ? val : false;
    });
    backend.setAuthorizedKeys(`${authorizedKeyLine}\n`);

    // 2. Connect via the UI (WebAuthn SSH -> etterminal bootstrap -> live ET session)
    await cdp.evaluate<void>(`document.getElementById('btn-panel-connect').click()`);
    await waitForCondition(async () => {
      return cdp.evaluate<boolean>(`(() => {
        const panel = document.getElementById('panel');
        const hud = document.getElementById('session-hud');
        const dot = document.getElementById('status-dot');
        return Boolean(panel?.hidden && !hud?.hidden && dot?.classList.contains('connected'));
      })()`);
    }, 20000);

    // Give the login shell a moment to start and accept input
    await new Promise((r) => setTimeout(r, 400));

    return {
      backend,
      browser,
      cdp,
      tmpDir: backend.tmpDir,
      async runShellCommand(cmd: string): Promise<void> {
        await cdp.send('Input.insertText', { text: cmd });
        await cdp.pressKey('Enter');
      },
      async appendDiagnostics(err: unknown): Promise<void> {
        if (err instanceof Error) {
          const pageLog = await cdp
            .evaluate<string>(`document.getElementById('log-box')?.textContent || ''`)
            .catch(() => '');
          const { etLogs, wsLogs } = backend.getLogs();
          err.message += `\n--- page log ---\n${pageLog}\n--- etserver logs ---\n${etLogs}\n--- server logs ---\n${wsLogs}`;
        }
      },
      close,
    };
  } catch (err) {
    if (err instanceof Error) {
      const pageLog = browser
        ? await browser.cdp
            .evaluate<string>(`document.getElementById('log-box')?.textContent || ''`)
            .catch(() => '')
        : '';
      const { etLogs, wsLogs } = backend.getLogs();
      err.message += `\n--- page log ---\n${pageLog}\n--- etserver logs ---\n${etLogs}\n--- server logs ---\n${wsLogs}`;
    }
    await close();
    throw err;
  }
}
