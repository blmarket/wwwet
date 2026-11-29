# wwwet

webauthn-based SSH web client

## Motivation

In a world of long running agents, you need access to shell in broader client
devices beyond traditional desktop/laptop. You'll find this useful when
attaching to tmux(or, consider try [tiri](https://github.com/blmarket/tiri))
and watch agents working.

Or, simply my Chromebook does not have anything equivalent to eternal terminal.

## Security

`wwwet` requires a WebAuthn authenticator supporting P-256 (`ES256`, or
OpenSSH's `sk-ecdsa-sha2-nistp256@openssh.com` key type). Theoretically
no private key can leave your authenticator, and no one cannot authenticate
without the private key.

Still you're required to follow security best practices, such as:

- Verify the SSH server's host key fingerprint is known value
- Follow suggested server configuration to avoid potential script attack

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

## Requirements

Running sshd (port 22), et (port 2022), and caddy+websockify to proxy your
websocket to those services.

## Development

Run the auto-reloading Vite dev server (reloads automatically on changes to `src/`, `index.html`, and `public/`, and bridges `/ws?token=...` to `localhost-ssh` / `localhost-et`):

```bash
npm run dev
```

Or via Nix:

```bash
nix run .#dev
```

Then open `http://127.0.0.1:5173`.

Optional environment variables:

- `WWWET_DEV_HOST` / `WWWET_DEV_PORT`: Listen host and port (default: `127.0.0.1:5173`)
- `WWWET_SSH_TARGET` / `WWWET_ET_TARGET`: Override default `localhost-ssh` (`127.0.0.1:22`) and `localhost-et` (`127.0.0.1:2022`) targets
- `WWWET_TARGET_CONFIG`: Path to a `websockify` `TokenFile` (`token: host:port` lines)
- `WWWET_WS_TARGET`: Proxy `/ws` to an external `websockify` server (e.g. `http://127.0.0.1:8765`) instead of using the built-in TCP bridge

## Quick Start (Nix)

Run the standalone `websockify` server with bundled static assets:

```bash
nix run . -- --listen 127.0.0.1:8765
```

Then open `http://localhost:8765`.

## Deployment with Caddy

WebAuthn requires a secure context (HTTPS outside of `localhost`). In production,
you can run `websockify` on loopback and let [Caddy](https://caddyserver.com/)
handle TLS, security headers, static assets, and WebSocket proxying.

### 1. Run `websockify`

Create a target config file (e.g. `websockify-targets.conf`) matching the tokens
in `public/config.json`:

```text
localhost-ssh: 127.0.0.1:22
localhost-et: 127.0.0.1:2022
```

Start `websockify` bound to loopback:

```bash
websockify --target-config /path/to/websockify-targets.conf 127.0.0.1:8765
```

### 2. Configure Caddy

`Caddyfile`:

```caddyfile
ssh.example.com {
    header {
        Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "no-referrer"
    }

    handle /ws {
        reverse_proxy 127.0.0.1:8765
    }

    handle {
        root * /path/to/wwwet/dist
        file_server
    }
}
```

### NixOS Example

If you add this repository as a flake input named `wwwet`, you can configure
Caddy and `websockify` in NixOS like this:

```nix
{ pkgs, wwwet, ... }:
let
  websockifyTargets = pkgs.writeText "websockify-targets.conf" ''
    localhost-ssh: 127.0.0.1:22
    localhost-et: 127.0.0.1:2022
  '';
in
{
  systemd.services.websockify = {
    enable = true;
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" "sshd.service" "et.service" ];
    serviceConfig = {
      DynamicUser = true;
      ExecStart = "${pkgs.python3Packages.websockify}/bin/websockify --target-config ${websockifyTargets} 127.0.0.1:8765";
      Restart = "always";
    };
  };

  services.caddy = {
    enable = true;
    virtualHosts."ssh.example.com".extraConfig = ''
      header {
        Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "no-referrer"
      }
      handle /ws {
        reverse_proxy 127.0.0.1:8765
      }
      handle {
        root * ${wwwet.packages.${pkgs.stdenv.hostPlatform.system}.default}
        file_server
      }
    '';
  };
}
```

## License

Licensed under the [GNU General Public License v3.0 or later](LICENSE) (`GPL-3.0-or-later`).
