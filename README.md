# webssh

webauthn-based SSH web client

## Security

To ensure maximum security, this assumes you have security token, and
only use it for authentication. You're required to follow security best
practices, such as:

- Check server fingerprint is known one

If it's broken, it means one or more of below:

- Client's security token is insecure so your private key can be leaked out of
  token
- Websockify is magically broken so that it can allow (...)?
- Ssh server is insecure so that it authenticates user without security token
- Eternal terminal is insecure so that it allows user not validated from ssh
  server
- Client's browser is so insecure so that it mocks whole your security token
  security.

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

## License

Licensed under the [GNU General Public License v3.0 or later](LICENSE) (`GPL-3.0-or-later`).
