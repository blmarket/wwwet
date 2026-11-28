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
      in
      {
        packages = {
          default = webssh;
          webssh = webssh;
          standalone = standalone;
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
        };

        devShells.default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_22
            pkgs.typescript
            pkgs.openssh
            pkgs.eternal-terminal
            pkgs.python3Packages.websockify
            standalone
          ];
        };
      });
}
