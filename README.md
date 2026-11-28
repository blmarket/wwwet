# webssh

webauthn-based SSH web client

## Security

To ensure maximum security, this assumes you have security token, and
only use it for authentication. You're required to follow security best
practices, such as:

- Check server fingerprint is known one

If it's broken, it means one or more of below:

- Static web assets are magically compromised so that it leaks session to 3rd
  party.
- Websockify is magically broken so that it can allow script injection to steal
  your session.
- Client's security token is insecure so your private key can be leaked out of
  token
- SSH server is insecure so that it authenticates user without security token
- Eternal Terminal is insecure so that it allows user not validated from ssh
  server
- Client's browser is so insecure so that it mocks your security token.

## Quick Start (Nix)

Run the standalone `websockify` server with bundled static assets:

```bash
nix run . -- --listen 127.0.0.1:8765
```

Then open localhost:8765

## Development & Tests

```bash
nix develop -c npm test
```

## License

Licensed under the [GNU General Public License v3.0 or later](LICENSE) (`GPL-3.0-or-later`).
