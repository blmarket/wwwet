# webssh

Static-only browser SSH (hardware WebAuthn) + Eternal Terminal client over `websockify`.

Authenticates directly to `sshd` via hardware WebAuthn (`webauthn-sk-ecdsa-sha2-nistp256@openssh.com`), bootstraps `etterminal`, and holds an E2E-encrypted Eternal Terminal session in the browser.

## Quick Start (Nix)

Run the standalone `websockify` server with bundled static assets:

```bash
nix run . -- --listen 127.0.0.1:8765
```

Options / environment variables:

- `--listen ADDR:PORT` (`WEBSSH_LISTEN`, default: `127.0.0.1:8765`)
- `--web DIR` (`WEBSSH_WEB_DIR`, default: built-in static assets)
- `--target-config FILE` (`WEBSSH_TARGET_CONFIG`)
- `--ssh-target HOST:PORT` (`WEBSSH_SSH_TARGET`, default: `127.0.0.1:22`)
- `--et-target HOST:PORT` (`WEBSSH_ET_TARGET`, default: `127.0.0.1:2022`)

Build static assets or standalone wrapper:

```bash
nix build .#webssh
nix build .#standalone
```

## Development & Tests

```bash
nix develop -c npm test
```
