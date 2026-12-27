# Orchard

Orchard deploys applications and background workers from GitHub to a single NixOS server. Declare each service in Nix, then push application changes without switching the host configuration. Follow a push from the application's checkout with the Orchard CLI.

```console
$ git push
$ orchard watch

  orchard · notes · production

  7ce42ab  Add keyboard shortcuts

  ✓ GitHub webhook received
  ✓ Fetch repository          1.2s
  ✓ Build Nix package         18.4s
  ✓ Activate release          1.1s
  ✓ Check health              1.0s

  Deployed successfully in 21.7s
  https://notes.example.org
```

Add an optional [orchard.toml](docs/manifest.md) beside the application flake to define how the service starts, which files it requires and when to run jobs. Use `orchard init` and `orchard validate` locally. Run `orchard doctor` in the app checkout to compare its requirements with your configured host before pushing. The NixOS host grants permissions to named jobs and commands.

## How deployment works

1. A signed GitHub push prompts Orchard to read the configured branch. Orchard also checks at startup and every five minutes by default. Rapid pushes can coalesce, so an intermediate commit may never build.
2. Orchard fetches the selected commit, builds its [locked Nix flake](docs/setup.md#application-contract) and checks the executable. The running service stays up during the build.
3. The default strategy restarts the systemd service in place and verifies startup. If verification fails, Orchard tries to restore the last verified release. For HTTP apps that tolerate two versions running together, [blue-green deployments](docs/setup.md#blue-green-deployments) verify the new process before switching traffic.
4. Orchard records the result in SQLite and keeps the current and previous distinct releases available for rollback. A failed attempt can leave the old release serving. Rollback switches code only. Back up persistent data separately.

Orchard is designed for trusted applications and operators. Everyone with management access can operate all configured services and read their logs. Review the [trust boundaries](docs/architecture.md#security-model) before granting access.

Already have a NixOS module for a stateful application? [Connect its existing service to Orchard](docs/migration.md#existing-stateful-services) and keep the same push workflow. Orchard can update the server while backups and admin commands use the last verified release.

## GitHub integration

The GitHub App reads repository contents and publishes [deployment statuses](docs/operations.md#github-reporting) for the exact SHA, including rollbacks. [Optional GitHub Checks](docs/setup.md#optional-github-checks) add a commit check with stage timings and a dashboard link when configured. Both reporting paths retry independently of activation.

Orchard runs on the host without a GitHub Actions workflow. It does **not** wait for CI or GitHub environment approvals. Enforce required checks before changes reach the deployment branch.

## Web interface

Sign in with [GitHub and two-factor authentication](docs/setup.md#github-sign-in) or use an operator access key over a private connection. Compare running services, verified releases and recent pushes, then open a deployment to inspect its stages and build output. Press `/` to jump to an application or deployment. See the [operator guide](docs/operations.md#web-interface) for controls and shortcuts.

## Install on NixOS

Use an x86-64 or ARM64 NixOS server with sandboxed multi-user Nix. Set up a [GitHub App and runtime files](docs/setup.md) first. In your infrastructure flake, pin a trusted copy of this project as a separate input. Replace the example URL with your fork or use a local flake path during development.

```nix
{
  inputs.orchard.url = "github:YOUR-ACCOUNT/orchard";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { nixpkgs, orchard, ... }: {
    nixosConfigurations.web01 = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [ orchard.nixosModules.default ./configuration.nix ];
    };
  };
}
```

Keep your existing host name, architecture, nixpkgs input and host modules. Merge the following settings into `configuration.nix`. Replace the operator user, App ID, repository, paths and domains. The example exposes the application and webhook through Caddy. The optional dashboard stays on loopback.

```nix
{
  users.users.operator.extraGroups = [ "orchard" ];
  services.orchard = {
    enable = true;
    caddy.enable = true;
    github = {
      appId = 123456;
      privateKeyFile = "/run/keys/orchard-app.pem";
      webhookSecretFile = "/run/keys/orchard-webhook";
      webhookDomain = "hooks.example.org";
    };
    dashboard = {
      enable = true;
      passwordFile = "/run/keys/orchard-dashboard";
    };
    apps.notes = {
      repo = "example/notes";
      domain = "notes.example.org";
      port = 4320;
      healthCheck = "/health";
    };
  };
}
```

Review the generated units and activate through your normal host deployment process. Orchard checks the branch immediately on startup. Reconnect SSH to pick up group membership. For this private dashboard, replace `web01` with your SSH alias, run `ssh -N -L 7979:127.0.0.1:7979 web01` and open `http://localhost:7979`. The hostname and port must match the configured origin. See [networking](docs/setup.md#networking) for HTTPS and shared webhook routing.

## Install the CLI separately

On an Apple Silicon Mac or Linux workstation, from this checkout, run the following. The name after `--ssh` is an existing OpenSSH destination.

```sh
nix profile install .#cli
orchard host add prod --ssh web01
orchard host use prod
orchard list
orchard status notes
orchard logs notes -f
```

The CLI connects over OpenSSH. Omit the app name when exactly one app matches the checkout's GitHub origin. Use `orchard deploy` to retry the branch tip. Use `orchard rollback` to verify the previous release and hold the observed tip. See [CLI usage](docs/operations.md#cli) for watch results, logs and host selection.

## Updating Orchard

Update the Orchard input in the infrastructure checkout with `nix flake update orchard`, review the pinned revision and deploy the host configuration. An application push never updates the host's flake. Before a rollout, run the [release checks](docs/development.md#release-checks) for that revision and test [webhook delivery](docs/development.md#direct-webhook-delivery) on the intended hostname.

## Guides

- [GitHub App, reverse proxy, application flake and NixOS options](docs/setup.md)
- [CLI, troubleshooting, backups and recovery](docs/operations.md)
- [Architecture, consistency and security boundaries](docs/architecture.md)
- [Migrating existing services and backup jobs](docs/migration.md)
- [Development, tests and release checks](docs/development.md)

## License

Orchard is available under the [MIT License](LICENSE).
