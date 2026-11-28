{
  description = "webssh: Static-only browser SSH (WebAuthn) + Eternal Terminal client for websockify";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-26.05";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachSystem [ "x86_64-linux" "aarch64-linux" ] (system:
      let
        pkgs = import nixpkgs { inherit system; };

        webssh = pkgs.buildNpmPackage {
          pname = "webssh";
          version = "0.1.0";
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./index.html
              ./package.json
              ./package-lock.json
              ./public
              ./src
              ./tsconfig.json
              ./vite.config.ts
            ];
          };

          npmDeps = pkgs.importNpmLock {
            npmRoot = ./.;
          };
          npmConfigHook = pkgs.importNpmLock.npmConfigHook;

          installPhase = ''
            runHook preInstall
            mkdir -p $out
            cp -r dist/* $out/
            runHook postInstall
          '';
        };

        defaultTargets = pkgs.writeText "webssh-targets.conf" ''
          localhost-ssh: 127.0.0.1:22
          localhost-et: 127.0.0.1:2022
        '';

        standalone = pkgs.writeShellApplication {
          name = "webssh-standalone";
          runtimeInputs = [ pkgs.python3Packages.websockify ];
          text = ''
            listen="''${WEBSSH_LISTEN:-127.0.0.1:8765}"
            web_dir="''${WEBSSH_WEB_DIR:-${webssh}}"
            target_config="''${WEBSSH_TARGET_CONFIG:-}"
            ssh_target="''${WEBSSH_SSH_TARGET:-}"
            et_target="''${WEBSSH_ET_TARGET:-}"
            extra_args=()

            while [ "$#" -gt 0 ]; do
              case "$1" in
                --listen)
                  listen="$2"
                  shift 2
                  ;;
                --web)
                  web_dir="$2"
                  shift 2
                  ;;
                --target-config)
                  target_config="$2"
                  shift 2
                  ;;
                --ssh-target)
                  ssh_target="$2"
                  shift 2
                  ;;
                --et-target)
                  et_target="$2"
                  shift 2
                  ;;
                -h|--help)
                  cat <<'EOF'
Usage: webssh-standalone [options] [-- extra websockify args...]

Options:
  --listen ADDR:PORT       Listen address (default: 127.0.0.1:8765, env: WEBSSH_LISTEN)
  --web DIR                Static assets directory (default: built-in webssh, env: WEBSSH_WEB_DIR)
  --target-config FILE     websockify target config file (env: WEBSSH_TARGET_CONFIG)
  --ssh-target HOST:PORT   Override localhost-ssh target (default: 127.0.0.1:22, env: WEBSSH_SSH_TARGET)
  --et-target HOST:PORT    Override localhost-et target (default: 127.0.0.1:2022, env: WEBSSH_ET_TARGET)
  -h, --help               Show this help
EOF
                  exit 0
                  ;;
                --)
                  shift
                  extra_args+=("$@")
                  break
                  ;;
                *)
                  extra_args+=("$1")
                  shift
                  ;;
              esac
            done

            if [ -n "$target_config" ]; then
              exec websockify \
                --web "$web_dir" \
                --file-only \
                --token-plugin TokenFile \
                --token-source "$target_config" \
                "''${extra_args[@]}" \
                "$listen"
            elif [ -n "$ssh_target" ] || [ -n "$et_target" ]; then
              tmp_targets="$(mktemp)"
              trap 'rm -f "$tmp_targets"' EXIT
              printf 'localhost-ssh: %s\nlocalhost-et: %s\n' \
                "''${ssh_target:-127.0.0.1:22}" \
                "''${et_target:-127.0.0.1:2022}" > "$tmp_targets"
              websockify \
                --web "$web_dir" \
                --file-only \
                --token-plugin TokenFile \
                --token-source "$tmp_targets" \
                "''${extra_args[@]}" \
                "$listen"
            else
              exec websockify \
                --web "$web_dir" \
                --file-only \
                --token-plugin TokenFile \
                --token-source "${defaultTargets}" \
                "''${extra_args[@]}" \
                "$listen"
            fi
          '';
        };
        dev = pkgs.writeShellApplication {
          name = "webssh-dev";
          runtimeInputs = [ pkgs.nodejs_22 ];
          text = ''
            host="''${WEBSSH_DEV_HOST:-127.0.0.1}"
            port="''${WEBSSH_DEV_PORT:-5173}"
            target_config="''${WEBSSH_TARGET_CONFIG:-}"
            ssh_target="''${WEBSSH_SSH_TARGET:-}"
            et_target="''${WEBSSH_ET_TARGET:-}"
            ws_target="''${WEBSSH_WS_TARGET:-}"
            extra_args=()

            while [ "$#" -gt 0 ]; do
              case "$1" in
                --host)
                  host="$2"
                  shift 2
                  ;;
                --port)
                  port="$2"
                  shift 2
                  ;;
                --target-config)
                  target_config="$2"
                  shift 2
                  ;;
                --ssh-target)
                  ssh_target="$2"
                  shift 2
                  ;;
                --et-target)
                  et_target="$2"
                  shift 2
                  ;;
                --ws-target)
                  ws_target="$2"
                  shift 2
                  ;;
                -h|--help)
                  cat <<'EOF'
Usage: webssh-dev [options] [-- extra vite args...]

Starts the Vite dev server with auto-reload and built-in /ws TCP bridge.

Options:
  --host HOST              Listen host (default: 127.0.0.1, env: WEBSSH_DEV_HOST)
  --port PORT              Listen port (default: 5173, env: WEBSSH_DEV_PORT)
  --target-config FILE     websockify-format target config file (env: WEBSSH_TARGET_CONFIG)
  --ssh-target HOST:PORT   Override localhost-ssh target (default: 127.0.0.1:22, env: WEBSSH_SSH_TARGET)
  --et-target HOST:PORT    Override localhost-et target (default: 127.0.0.1:2022, env: WEBSSH_ET_TARGET)
  --ws-target URL          Proxy /ws to an external websockify URL (env: WEBSSH_WS_TARGET)
  -h, --help               Show this help
EOF
                  exit 0
                  ;;
                --)
                  shift
                  extra_args+=("$@")
                  break
                  ;;
                *)
                  extra_args+=("$1")
                  shift
                  ;;
              esac
            done

            if [ ! -x "./node_modules/.bin/vite" ]; then
              echo "node_modules not found in $(pwd); run 'npm install' first." >&2
              exit 1
            fi

            export WEBSSH_DEV_HOST="$host"
            export WEBSSH_DEV_PORT="$port"
            [ -n "$target_config" ] && export WEBSSH_TARGET_CONFIG="$target_config"
            [ -n "$ssh_target" ] && export WEBSSH_SSH_TARGET="$ssh_target"
            [ -n "$et_target" ] && export WEBSSH_ET_TARGET="$et_target"
            [ -n "$ws_target" ] && export WEBSSH_WS_TARGET="$ws_target"

            exec ./node_modules/.bin/vite "''${extra_args[@]}"
          '';
        };
      in
      {
        packages = {
          default = webssh;
          webssh = webssh;
          standalone = standalone;
          dev = dev;
        };

        apps = {
          default = {
            type = "app";
            program = "${standalone}/bin/webssh-standalone";
          };
          standalone = {
            type = "app";
            program = "${standalone}/bin/webssh-standalone";
          };
          dev = {
            type = "app";
            program = "${dev}/bin/webssh-dev";
          };
        };

        devShells.default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_22
            pkgs.typescript
            pkgs.openssh
            pkgs.eternal-terminal
            pkgs.python3Packages.websockify
            standalone
            dev
          ];
        };
      });
}
