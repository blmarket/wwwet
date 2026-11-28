# Market Comparison: Security-Key SSH & Browser SSH Clients

Why do we need `wwwet`? when there are bunch of other solutions?

This document compares `wwwet` against existing browser SSH clients,
zero-trust/bastion platforms, and native SSH workflows that use hardware
security keys (FIDO2 / WebAuthn / smartcards).

## Key features

- Minimal attack vector - our intended use case leverage existing products,
  with 0 custom product running on the server.
- Secure key management - as the private key is stored in secure storage (e.g.
  FIDO2 security keys / device secure enclave) we're as secure as those
  hardware-backed keystores.
- Session roaming - as the session backed by [eternal
  terminal](https://eternalterminal.dev/), user don't need to worry about lost
  connections.

## Comparison Matrix

| Product / Project | Category | Client Runtime | Security Key Auth Mechanism | Trusted Middleman? | Session Persistence (Roaming) | Server Requirements |
| --- | --- | --- | --- | --- | --- | --- |
| **`wwwet`** | Direct browser SSH | Static PWA (TS + WebCrypto) | Native OpenSSH `webauthn-sk` (direct to `sshd`) | **No** (dumb TCP/WS bridge) | **Yes** (Eternal Terminal) | Stock `sshd` (8.3+) + `et` + `websockify` |
| **`c2FmZQ/sshterm`** | Direct browser SSH | Static web app (Go WASM) | Native OpenSSH `webauthn-sk` (direct to `sshd`) | **No** (WS-to-TCP proxy) | No (drops on WS disconnect) | Stock `sshd` (8.3+) + WS proxy |
| **Chrome Secure Shell (`nassh`)** | Browser extension SSH | Chrome extension (WASM) | Hardware key via extension/agent bridges | **No** (optional relay) | No (unless `tmux`/`mosh` inside) | Stock `sshd` (+ optional relay) |
| **Teleport** | Zero-trust bastion | Web UI + native `tsh` | WebAuthn to Teleport Proxy/CA → short-lived SSH cert | **Yes** (Proxy + CA) | Partial (session recording/rejoin) | Teleport cluster/agents |
| **Cloudflare Access (Browser SSH)** | Zero-trust bastion | Browser-rendered terminal | WebAuthn to IdP/Access → short-lived SSH cert | **Yes** (Cloudflare edge + CA) | No | `cloudflared` + CA trust on `sshd` |
| **Tailscale SSH** | Mesh VPN + SSH | Native `ssh` + Web Console | WebAuthn at IdP (with optional Check Mode re-auth) | **Yes** (IdP + Tailscale control plane) | Partial (WireGuard roaming; web console drops on WS) | Tailscale daemon on host |
| **Sshwifty / WebSSH2 / Guacamole / Cockpit** | Self-hosted web terminal | Web UI + backend SSH proxy | WebAuthn only at reverse proxy / IdP (not `sshd`) | **Yes** (backend terminates SSH) | Varies (Guacamole/backend can keep PTY) | Backend web server + `sshd` |
| **OpenSSH CLI (`ed25519-sk`)** | Native CLI | OS binary (`libfido2`) | Native FIDO2 `sk-ssh-ed25519` / `sk-ecdsa` | **No** | No (pair with `et` or `mosh`) | Stock `sshd` (8.2+) |
| **Termius / Blink Shell** | Native desktop/mobile | Native apps (iOS/macOS/etc.) | FIDO2 / PIV / Secure Enclave (OS APIs) | **No** (optional cloud sync) | Blink: Mosh; Termius: basic reconnect | Stock `sshd` (+ Mosh for Blink) |

---

## Compared with other products

Below are `wwwet`'s pros and cons compared to each existing product.

### [`c2FmZQ/sshterm`](https://github.com/c2FmZQ/sshterm)

Compiles Go's `x/crypto/ssh` into WebAssembly paired with `xterm.js` and
supports `webauthn-sk-ecdsa-sha2-nistp256@openssh.com` directly against `sshd`.

- **Pros**:
  - Zero custom server code to deploy and audit — relies only on stock
    components (e.g., `caddy` / `websockify`).
  - Lightweight pure-TypeScript + WebCrypto client instead of a heavier Go WASM
    payload to ship and audit.
  - Built-in Eternal Terminal integration keeps sessions alive across mobile
    and flaky network disconnects.
- **Cons**:
  - Smaller SSH feature set compared to Go's mature `x/crypto/ssh`
    implementation (no SFTP, port forwarding, or broad algorithm/key-type
    coverage).

### [Chrome Secure Shell (`nassh` / `hterm`)](https://chromium.googlesource.com/apps/libapps/+/HEAD/nassh/)

Google's long-running SSH client for Chrome and ChromeOS, built around WASM
OpenSSH and the `hterm` terminal emulator.

- **Pros**:
  - Portable static web app / PWA that works in any modern browser, not tied to
    Chrome/ChromeOS extensions.
  - Uses standard browser WebAuthn directly rather than relying on extension or
    agent bridges (e.g., gnubby/smartcard connectors).
  - Built-in session roaming via Eternal Terminal without needing `tmux` or
    `mosh` separately.
- **Cons**:
  - Narrower SSH feature set and less battle-tested terminal ecosystem than
    `nassh` + `hterm`.

### [Teleport](https://goteleport.com/)

Enterprise zero-trust access platform offering both a web terminal UI and a
native `tsh` CLI, using WebAuthn against Teleport's CA to mint short-lived SSH
certificates.

- **Pros**:
  - No **trusted middleman** (no Teleport Proxy or CA) in the threat model —
    end-to-end encrypted directly from browser to `sshd`.
  - Dramatically simpler to operate for personal, homelab, or
    small-infrastructure setups (no cluster or node agents to maintain).
  - Zero custom server-side software to keep updated and audited.
- **Cons**:
  - Still requires managing per-host `authorized_keys` instead of short-lived
    SSH certificates.
  - No centralized RBAC, audit logging, session recording/sharing, or instant
    fleet-wide revocation.

### [Cloudflare Access (Browser-Rendered SSH)](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/use-cases/ssh/)

Zero-trust SaaS bastion that authenticates users via an IdP (with WebAuthn),
mints short-lived SSH certificates, and renders an SSH terminal in the browser
over Cloudflare Tunnel (`cloudflared`).

- **Pros**:
  - No **trusted third-party middleman** terminating and rendering the SSH
    session.
  - No vendor lock-in, no third-party CA trust on `sshd`, and no `cloudflared`
    daemon required.
  - Session roaming via Eternal Terminal instead of dropping on network
    disconnects.
- **Cons**:
  - Requires self-hosting the static frontend + WebSocket proxy and exposing an
    HTTPS endpoint (rather than outbound-only tunnels).
  - No centralized SaaS SSO/IdP policy enforcement or short-lived certificates.

### [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh)

Mesh VPN with built-in SSH authorization tied to your identity provider (with
optional Check Mode WebAuthn re-authentication) and a browser-based Web
Console.

- **Pros**:
  - No **trusted middleman** (IdP + Tailscale control plane) in authentication
    and authorization.
  - No Tailscale daemon required on every host or client.
  - Browser sessions survive network drops via Eternal Terminal, whereas
    Tailscale's Web Console drops on WebSocket disconnects.
- **Cons**:
  - No built-in WireGuard mesh networking or NAT traversal.
  - No centralized ACLs or zero-`authorized_keys` management.

### Self-Hosted Web Terminals ([Sshwifty](https://github.com/nirui/sshwifty), [WebSSH2](https://github.com/billchurch/webssh2), [Apache Guacamole](https://guacamole.apache.org/), [Cockpit](https://cockpit-project.org/))

Self-hosted web applications where a backend server renders or proxies the
terminal and terminates the SSH connection on the server side.

- **Pros**:
  - **True end-to-end encryption** from browser to `sshd` — a compromised web
    host/proxy cannot steal credentials or hijack active sessions.
  - Hardware security key cryptographically signs the SSH `USERAUTH_REQUEST`
    itself rather than only gating a fronting reverse proxy/IdP.
  - Zero custom backend web application to run and audit.
- **Cons**:
  - Requires OpenSSH 8.3+ (`webauthn-sk` support) on the target host and cannot
    connect to legacy SSH servers.
  - Does not integrate out of the box with existing SSO/OIDC portals (e.g.,
    Authelia, Authentik) as the sole auth layer.

