const decoder = new TextDecoder();

export interface WebsockifyTargetTokens {
  id: string;
  label?: string;
  sshToken?: string;
  etToken?: string;
}

export type TokenProbeReason =
  | 'ok'
  | 'missing-token'
  | 'connect-failed'
  | 'closed-early'
  | 'unexpected-protocol'
  | 'timeout';

export interface TokenProbeResult {
  ok: boolean;
  token: string;
  url: string;
  reason: TokenProbeReason;
  detail: string;
}

export interface WebsockifyCheckResult {
  ok: boolean;
  title: string;
  errors: string[];
  hint: string;
  ssh?: TokenProbeResult;
  et?: TokenProbeResult;
}

export interface CheckWebsockifyOptions {
  wsOrigin: string;
  wsPath: string;
  target: WebsockifyTargetTokens;
  protocol?: string;
  WebSocketImpl?: typeof WebSocket;
  connectTimeoutMs?: number;
  sshBannerTimeoutMs?: number;
  etGraceMs?: number;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const t = timer as unknown as { unref?: () => void };
  t.unref?.();
}

function normalizeWsPath(wsPath: string): string {
  const trimmed = wsPath.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function buildWsUrl(wsOrigin: string, wsPath: string, token: string): string {
  return `${wsOrigin}${wsPath}?token=${encodeURIComponent(token)}`;
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === 'string') {
    return new TextEncoder().encode(data);
  }
  return new Uint8Array(0);
}

function probeToken({
  mode,
  wsOrigin,
  wsPath,
  token,
  WebSocketImpl,
  connectTimeoutMs,
  sshBannerTimeoutMs,
  etGraceMs,
}: {
  mode: 'ssh' | 'et';
  wsOrigin: string;
  wsPath: string;
  token: string;
  WebSocketImpl: typeof WebSocket;
  connectTimeoutMs: number;
  sshBannerTimeoutMs: number;
  etGraceMs: number;
}): Promise<TokenProbeResult> {
  const cleanToken = token.trim();
  if (!cleanToken) {
    return Promise.resolve({
      ok: false,
      token: '',
      url: '',
      reason: 'missing-token',
      detail: `Missing ${mode === 'ssh' ? 'sshToken' : 'etToken'} in config.json.`,
    });
  }

  const url = buildWsUrl(wsOrigin, wsPath, cleanToken);
  const pathWithToken = `${wsPath}?token=${encodeURIComponent(cleanToken)}`;

  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = new WebSocketImpl(url);
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      resolve({
        ok: false,
        token: cleanToken,
        url,
        reason: 'connect-failed',
        detail: `Failed to open WebSocket to ${pathWithToken}: ${msg}`,
      });
      return;
    }

    let settled = false;
    let opened = false;
    let receivedText = '';
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let postOpenTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: TokenProbeResult) => {
      if (settled) return;
      settled = true;
      if (connectTimer !== null) clearTimeout(connectTimer);
      if (postOpenTimer !== null) clearTimeout(postOpenTimer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close(1000, 'probe');
        }
      } catch {
        // ignore close errors during probe cleanup
      }
      resolve(result);
    };

    const onOpen = () => {
      opened = true;
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }

      if (mode === 'ssh') {
        postOpenTimer = setTimeout(() => {
          finish({
            ok: false,
            token: cleanToken,
            url,
            reason: 'timeout',
            detail: `Connected to ${pathWithToken}, but timed out waiting for an SSH banner.`,
          });
        }, sshBannerTimeoutMs);
        unrefTimer(postOpenTimer);
      } else {
        postOpenTimer = setTimeout(() => {
          finish({
            ok: true,
            token: cleanToken,
            url,
            reason: 'ok',
            detail: 'OK',
          });
        }, etGraceMs);
        unrefTimer(postOpenTimer);
      }
    };

    const onMessage = (ev: MessageEvent) => {
      const bytes = toBytes(ev.data);
      if (bytes.length === 0) return;
      receivedText += decoder.decode(bytes, { stream: true });

      if (mode === 'ssh') {
        if (receivedText.startsWith('SSH-')) {
          finish({
            ok: true,
            token: cleanToken,
            url,
            reason: 'ok',
            detail: 'OK',
          });
        } else if (receivedText.length >= 4 || receivedText.includes('\n')) {
          finish({
            ok: false,
            token: cleanToken,
            url,
            reason: 'unexpected-protocol',
            detail: `Connected to ${pathWithToken}, but upstream did not send an SSH banner (check target port).`,
          });
        }
      } else if (receivedText.startsWith('SSH-')) {
        finish({
          ok: false,
          token: cleanToken,
          url,
          reason: 'unexpected-protocol',
          detail: `Connected to ${pathWithToken}, but upstream sent an SSH banner instead of Eternal Terminal.`,
        });
      }
    };

    const onError = () => {
      if (!opened) {
        finish({
          ok: false,
          token: cleanToken,
          url,
          reason: 'connect-failed',
          detail: `WebSocket connection to ${pathWithToken} failed.`,
        });
      }
    };

    const onClose = (ev: CloseEvent) => {
      const reasonSuffix = ev.reason ? `: ${ev.reason}` : '';
      if (!opened) {
        finish({
          ok: false,
          token: cleanToken,
          url,
          reason: 'connect-failed',
          detail: `WebSocket handshake to ${pathWithToken} failed (code ${ev.code}${reasonSuffix}).`,
        });
      } else {
        finish({
          ok: false,
          token: cleanToken,
          url,
          reason: 'closed-early',
          detail: `Websockify closed ${pathWithToken} immediately (code ${ev.code}${reasonSuffix}).`,
        });
      }
    };

    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);

    connectTimer = setTimeout(() => {
      finish({
        ok: false,
        token: cleanToken,
        url,
        reason: 'timeout',
        detail: `Timed out connecting WebSocket to ${pathWithToken}.`,
      });
    }, connectTimeoutMs);
    unrefTimer(connectTimer);
  });
}

export async function checkWebsockify({
  wsOrigin,
  wsPath,
  target,
  protocol,
  WebSocketImpl = globalThis.WebSocket,
  connectTimeoutMs = 4000,
  sshBannerTimeoutMs = 2500,
  etGraceMs = 300,
}: CheckWebsockifyOptions): Promise<WebsockifyCheckResult> {
  if (protocol && protocol !== 'http:' && protocol !== 'https:') {
    return {
      ok: false,
      title: 'Websockify is not available from a local file',
      errors: [`Page was opened with protocol "${protocol}" instead of http: or https:.`],
      hint: 'Serve wwwet over HTTP/HTTPS (for example via websockify --web, Vite dev server, or a reverse proxy like Caddy).',
    };
  }

  const normalizedPath = normalizeWsPath(wsPath);
  if (!normalizedPath) {
    return {
      ok: false,
      title: 'Websockify path is not configured',
      errors: ['config.json is missing a valid "wsPath" value.'],
      hint: 'Set "wsPath" (for example "/ws") in config.json.',
    };
  }

  const [ssh, et] = await Promise.all([
    probeToken({
      mode: 'ssh',
      wsOrigin,
      wsPath: normalizedPath,
      token: target.sshToken ?? '',
      WebSocketImpl,
      connectTimeoutMs,
      sshBannerTimeoutMs,
      etGraceMs,
    }),
    probeToken({
      mode: 'et',
      wsOrigin,
      wsPath: normalizedPath,
      token: target.etToken ?? '',
      WebSocketImpl,
      connectTimeoutMs,
      sshBannerTimeoutMs,
      etGraceMs,
    }),
  ]);

  if (ssh.ok && et.ok) {
    return {
      ok: true,
      title: '',
      errors: [],
      hint: '',
      ssh,
      et,
    };
  }

  const errors: string[] = [];
  if (!ssh.ok) {
    errors.push(`SSH (${target.sshToken || 'unconfigured'}): ${ssh.detail}`);
  }
  if (!et.ok) {
    errors.push(`ET (${target.etToken || 'unconfigured'}): ${et.detail}`);
  }

  const sshTokenLabel = target.sshToken || 'sshToken';
  const etTokenLabel = target.etToken || 'etToken';

  let title: string;
  let hint: string;

  if (!ssh.ok && !et.ok) {
    const bothUnreachable =
      (ssh.reason === 'connect-failed' || ssh.reason === 'timeout') &&
      (et.reason === 'connect-failed' || et.reason === 'timeout');
    title = bothUnreachable
      ? 'Websockify is not reachable or not properly configured'
      : 'Websockify targets are not properly configured';
    hint = bothUnreachable
      ? `Ensure websockify is running, ${normalizedPath} is proxied to it, and "${sshTokenLabel}" (sshd) and "${etTokenLabel}" (etserver) are configured in websockify's --target-config.`
      : `Verify that "${sshTokenLabel}" (sshd) and "${etTokenLabel}" (etserver) are configured in websockify's --target-config and both services are running.`;
  } else if (!ssh.ok) {
    title = 'Websockify SSH target is not properly configured';
    hint = `Websockify is reachable, but SSH token "${sshTokenLabel}" failed. Check "${sshTokenLabel}" in websockify's --target-config and ensure sshd is running.`;
  } else {
    title = 'Websockify ET target is not properly configured';
    hint = `Websockify is reachable, but ET token "${etTokenLabel}" failed. Check "${etTokenLabel}" in websockify's --target-config and ensure etserver is running.`;
  }

  return {
    ok: false,
    title,
    errors,
    hint,
    ssh,
    et,
  };
}
