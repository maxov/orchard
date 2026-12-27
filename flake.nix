{
  description = "Orchard · single-host deployments for NixOS";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  outputs =
    { self, nixpkgs }:
    let
      each = nixpkgs.lib.genAttrs [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      packages =
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          node = pkgs.nodejs_24;
          pnpm = pkgs.pnpm_10;
        in
        rec {
          default = if pkgs.stdenv.hostPlatform.isDarwin then cli else server;
          cli = pkgs.writeShellApplication {
            name = "orchard";
            text = ''
              export PATH="${pkgs.python3}/bin:$PATH:${
                pkgs.lib.makeBinPath [
                  pkgs.git
                  pkgs.openssh
                ]
              }"
              exec ${node}/bin/node ${./src}/cli.ts "$@"
            '';
          };
          server = pkgs.stdenvNoCC.mkDerivation (final: {
            pname = "orchard";
            version = "0.1.0";
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./src
                ./web
                ./public
                ./tests
                ./index.html
                ./package.json
                ./pnpm-lock.yaml
                ./tsconfig.json
                ./vite.config.ts
                ./playwright.config.ts
              ];
            };
            nativeBuildInputs = [
              node
              pnpm
              pkgs.pnpmConfigHook
              pkgs.makeWrapper
              pkgs.git
              pkgs.python3
            ];
            pnpmDeps = pkgs.fetchPnpmDeps {
              inherit (final) pname version src;
              inherit pnpm;
              fetcherVersion = 3;
              hash = "sha256-YAnoA7aNU2LUo+ONDNEQQqFTUG5BfaHi4oYRntA3QJs=";
            };
            buildPhase = "pnpm check && pnpm build";
            doCheck = true;
            checkPhase = "pnpm test";
            installPhase = ''
              mkdir -p $out/lib/orchard
              cp -r dist src package.json $out/lib/orchard/
              mkdir -p $out/lib/orchard/node_modules/@hono
              cp -rL node_modules/hono $out/lib/orchard/node_modules/
              cp -rL node_modules/@hono/node-server $out/lib/orchard/node_modules/@hono/
              makeWrapper ${node}/bin/node $out/bin/orchard-server --add-flags "$out/lib/orchard/src/main.ts"
              makeWrapper ${node}/bin/node $out/bin/orchard-rpc --add-flags "$out/lib/orchard/src/rpc.ts"
            '';
          });
        };
    in
    {
      nixosModules.default = import ./nix/module.nix self;
      checks = each (
        s:
        let
          pkgs = nixpkgs.legacyPackages.${s};
        in
        {
          inherit (self.packages.${s}) cli server;
        }
        // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          module = import ./nix/evaluation.nix {
            inherit self nixpkgs;
            system = s;
          };
          lifecycle = import ./nix/test.nix { inherit pkgs self; };
        }
      );
      packages = each packages;
      devShells = each (
        s:
        let
          pkgs = nixpkgs.legacyPackages.${s};
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              nodejs_24
              pnpm_10
              git
              python3
              openssl
              nixfmt
            ];
          };
        }
      );
    };
}
