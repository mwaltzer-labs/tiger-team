{
  description = "Tiger Team development tools";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  inputs.nixpkgs-node.url = "github:NixOS/nixpkgs/65f9a5f6d425dbe305d68d05b38ed47e2d852511";

  outputs = { nixpkgs, nixpkgs-node, ... }:
    let
      lib = nixpkgs.lib;

      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];

      # One helper for the packages, checks and dev shells. The Node pin is
      # separate from the main nixpkgs.
      forAllSystems = f: lib.genAttrs systems (system: f {
        pkgs = nixpkgs.legacyPackages.${system};
        nodejs = nixpkgs-node.legacyPackages.${system}.nodejs_26;
      });

      # A GOROOT from another Go install (Mise, for example) breaks the Nix Go.
      # GOTOOLCHAIN=local stops Go from downloading a different toolchain.
      goHook = ''
        unset GOROOT
        export GOTOOLCHAIN=local
      '';

      uploaderVersion = lib.strings.trim (builtins.readFile ./tools/qm-uploader/VERSION);

      addonVersion =
        let
          tocLines = lib.splitString "\n" (builtins.readFile ./addon/TigerQuartermaster/TigerQuartermaster.toc);
          versionLine = lib.findFirst (line: lib.hasPrefix "## Version: " line) "" tocLines;
        in
        lib.strings.trim (lib.removePrefix "## Version: " versionLine);

      mkPackages = { pkgs, ... }:
        let
          qm-uploader = pkgs.buildGoModule {
            pname = "qm-uploader";
            version = uploaderVersion;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./tools/qm-uploader
                ./addon/TigerQuartermaster
                ./addon/test/fixtures
              ];
            };
            modRoot = "tools/qm-uploader";
            vendorHash = null;
            doCheck = true;
            dontFixup = true;
            nativeCheckInputs = [ pkgs.lua5_1 ];
            env = {
              CGO_ENABLED = 0;
              TZ = "UTC";
            };
            buildPhase = ''
              runHook preBuild
              export TZ=UTC
              export CGO_ENABLED=0
              export GOTOOLCHAIN=local
              flags="-buildid= -X tigerteam.gg/qm-uploader/internal/version.Version=${uploaderVersion}"
              work=$(mktemp -d)
              mkdir -p "$TMPDIR/nix-build-out" "$work/source"
              cp -R go.mod main.go cmd internal "$work/source/"
              chmod -R u+w "$work/source"
              [ ! -f go.sum ] || cp go.sum "$work/source/"
              GOOS= GOARCH= go run ./cmd/gen-winres "$work/source" "${uploaderVersion}"
              for program in qm-uploader qm-installer; do
                package=.
                [ "$program" = qm-installer ] && package=./cmd/qm-installer
                for target in windows/amd64 darwin/arm64 linux/amd64; do
                  os=''${target%/*}
                  arch=''${target#*/}
                  name="$program-${uploaderVersion}-$os-$arch"
                  if [ "$os" = windows ]; then
                    name="$name.exe"
                    GOOS=$os GOARCH=$arch go -C "$work/source" build -trimpath -buildvcs=false -ldflags "-w $flags" -o "$TMPDIR/nix-build-out/$name" "$package"
                  else
                    GOOS=$os GOARCH=$arch go build -trimpath -buildvcs=false -ldflags "-s -w $flags" -o "$TMPDIR/nix-build-out/$name" "$package"
                  fi
                done
              done
              (cd "$TMPDIR/nix-build-out" && sha256sum "qm-uploader-${uploaderVersion}-"* "qm-installer-${uploaderVersion}-"* > SHA256SUMS)
              runHook postBuild
            '';
            checkPhase = ''
              runHook preCheck
              export TZ=UTC
              export CGO_ENABLED=0
              export GOTOOLCHAIN=local
              go vet ./...
              go test ./...
              runHook postCheck
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp -R "$TMPDIR/nix-build-out/." "$out/"
              runHook postInstall
            '';
          };

          addon = pkgs.runCommand "tiger-team-addon-${addonVersion}" {
            nativeBuildInputs = [ pkgs.lua5_1 pkgs.zip ];
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./addon
                ./apps/bot/src/domain/addon-sync.ts
              ];
            };
          } ''
            work=$(mktemp -d)
            cp -R "$src/." "$work/"
            chmod -R u+w "$work"
            cd "$work"
            sh addon/package.sh "$out" --release
          '';

          downloads = pkgs.runCommand "tiger-team-downloads-${addonVersion}" {
            nativeBuildInputs = [ pkgs.lua5_1 pkgs.zip pkgs.unzip pkgs.jq pkgs.go pkgs.rcodesign ];
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./addon
                ./tools/qm-uploader
                ./apps/bot/src/domain/addon-sync.ts
              ];
            };
          } ''
            export HOME="$TMPDIR"
            export GOCACHE="$TMPDIR/go-cache"
            export GOPATH="$TMPDIR/gopath"
            export GOTOOLCHAIN=local
            work=$(mktemp -d)
            cp -R "$src/." "$work/"
            chmod -R u+w "$work"
            cd "$work"
            sh addon/build-downloads.sh "$out"
            verify=$(mktemp -d)
            unzip -q "$out/TigerQuartermaster-${addonVersion}.zip" -d "$verify"
            lua addon/test/manifest.test.lua "$verify/TigerQuartermaster" --downloads
            jq -e '.addon.version and .uploader.version and .installer.version' "$out/manifest.json" > /dev/null
          '';
        in
        {
          inherit qm-uploader addon downloads;
        }
        // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          events-browser = pkgs.runCommand "tiger-team-events-browser" { } ''
            mkdir -p "$out"
            ln -s ${pkgs.chromium} "$out/chromium"
            ln -s ${pkgs.playwright-driver} "$out/playwright-driver"
            ln -s ${pkgs.dejavu_fonts} "$out/dejavu_fonts"
            ln -s ${pkgs.noto-fonts-color-emoji} "$out/noto-fonts-color-emoji"
          '';
        };
    in {
      packages = forAllSystems mkPackages;

      checks = forAllSystems ({ pkgs, nodejs }:
        let
          pkgsOut = mkPackages { inherit pkgs nodejs; };
        in {
          # Every tracked shell script. Severity error also catches syntax errors.
          # Warnings in older scripts stay out of this check.
          shellcheck = pkgs.runCommand "tiger-team-shellcheck" {
            nativeBuildInputs = [ pkgs.shellcheck pkgs.findutils ];
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.fileFilter (file: file.hasExt "sh") ./.;
            };
          } ''
            cd "$src"
            find . -name '*.sh' -print0 | xargs -0 shellcheck --severity=error
            mkdir -p "$out"
          '';

          actionlint = pkgs.runCommand "tiger-team-actionlint" {
            nativeBuildInputs = [ pkgs.actionlint pkgs.shellcheck ];
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./.github/actionlint.yaml
                ./.github/workflows
              ];
            };
          } ''
            cd "$src"
            actionlint -config-file .github/actionlint.yaml .github/workflows/*.yml
            mkdir -p "$out"
          '';

          luacheck = pkgs.runCommand "tiger-team-luacheck" {
            nativeBuildInputs = [ pkgs.lua51Packages.luacheck ];
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./.luacheckrc
                ./addon/TigerQuartermaster
              ];
            };
          } ''
            cd "$src"
            luacheck --no-cache --config .luacheckrc addon/TigerQuartermaster
            mkdir -p "$out"
          '';

          inherit (pkgsOut) qm-uploader downloads;
        });

      devShells = forAllSystems ({ pkgs, nodejs }:
        let
          addonPackages = [ pkgs.lua5_1 pkgs.lua51Packages.luacheck nodejs pkgs.zip pkgs.unzip pkgs.go pkgs.rcodesign ];
        in {
          # Every runtime and CLI the project uses, off the host (`use flake` in .envrc).
          default = pkgs.mkShell {
            packages = [
              nodejs
              pkgs.bun
              pkgs.python3
              pkgs.go
              pkgs.lua5_1
              pkgs.lua51Packages.luacheck
              pkgs.zip
              pkgs.unzip
              pkgs.jq
              pkgs.actionlint
              pkgs.shellcheck
              pkgs.z3
              pkgs.rcodesign
            ];
            shellHook = goHook;
          };
          # The addon build and its tests: `nix develop .#addon`.
          addon = pkgs.mkShell {
            packages = addonPackages;
            shellHook = goHook;
          };
          # Local Windows Authenticode signing and verification: `nix develop .#release`.
          release = pkgs.mkShell {
            packages = addonPackages ++ [ pkgs.osslsigncode ];
            shellHook = goHook;
          };
        });
    };
}
