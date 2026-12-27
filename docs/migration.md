# Migrating an existing service to Orchard

Keep your existing process for applying NixOS configuration. Move one application at a time to Orchard for Git updates, builds and releases. Rehearse the migration on a disposable host before changing a live system.

## Rehearse first

1. Inventory each app's repo, branch, flake output, executable, systemd unit, UID/GID, data paths, environment files, egress, probe, proxy routes, backup jobs, monitoring and last verified SHA. Record both old roots and the host generation needed to revert. Never put production secrets or application data in this project.
2. Run the [NixOS VM check](development.md#release-checks) on an isolated Linux machine. Rehearse [signed pushes and deployment reporting](development.md#github-rehearsal) with an authorized test installation. If using optional Checks, also verify their separate permission and delivery. Check failed builds, bad health, interrupted activation, a manual rollback, restart and persistence. Include a backup or read-only companion invocation during candidate startup.
3. Review the branch tip and freeze pushes. Choose a revision that is compatible with existing data and backup formats. Orchard starts a new release history, so the first deployment has no rollback target. Preserve old roots and rollback procedures through at least two successful distinct Orchard releases.
4. Take and verify an off-host backup. Test an offline restore. Schedule a maintenance window. Disable automatic deployments for this app in the previous system and wait for any running deployments or rollbacks to finish. Suspend companion timers during the first handoff. Never let two controllers restart the same service.
5. Replace that app's declaration in one reviewed host change. Keep the previous host generation available and allow for downtime until Orchard's first verification. Avoid overlapping a host switch with an app deployment.

## Ordinary services

Declare the service under `services.orchard.apps.NAME`. For a GitHub repository, set `repo` to `owner/repository` and grant the [GitHub App](setup.md#prepare-github) access. Keep review and CI enforcement on the deployment branch. Orchard reports outcomes asynchronously and does not wait for approval. Transfer branch, package, executable, port, health, public environment and limits. Replace deploy keys only after proving the new installation works. Retain your existing proxy or delegate that route to Caddy once.

By default, Orchard runs the app as `orchard-app-NAME` and stores its data in `/var/lib/orchard-app-NAME`. For a stateful app, either preserve the existing non-root unit with `runtimeService` or take it offline and migrate its state with the correct UID, mode and secret paths. Never start a stateful service against an accidentally empty directory.

## Existing stateful services

Keep the reviewed NixOS module that owns the service, data directory, user, group, credentials, sandbox, proxy and backup timers. Let Orchard deploy the executable. After this one-time handoff, push compatible application changes to the configured branch and follow them with `orchard watch`. No host switch or separate deploy command is needed for routine releases.

For example, suppose an existing module uses `services.catalog.package` to run `ledger serve` in `catalog.service` and `ledger backup` in a timer. Point its package option at Orchard's generated package. The module and GitHub configuration are assumed to be in place.

```nix
{ config, ... }:
{
  services.orchard.apps.records = {
    repo = "example/records";
    executable = "ledger";
    runtimeService = "catalog";
    runtimeCommand = "serve";
    port = 8081;
    healthCheck = "/health";
  };

  services.catalog.package = config.services.orchard.apps.records.runtimePackage;
  systemd.services.catalog.unitConfig.AssertPathExists = "/var/lib/catalog/data.sqlite";
}
```

Orchard restarts the existing unit and checks its health. Custom units use the default `restart` strategy. Check that the module runs the configured executable with the exact first argument `serve`. Only that invocation can start the candidate. Outside activation it runs the verified release. The package forwards all arguments unchanged. Backup and admin commands use the verified release throughout activation and fail until the first release is verified. Reserve the serving subcommand for the service.

The launcher refuses UID 0. Run companions under a non-root account with access to the release directory through the service group. Give upload credentials only to the backup unit. Keep the existing data assertion or equivalent guard against accidentally starting with empty storage. On a new host, restore the database first. If the module already manages a proxy route, avoid declaring it twice.

If you configure `ExecStart` directly, you can still use `${config.services.orchard.apps.records.launcher}/bin/orchard-run --candidate -- serve` for the service and `orchard-run -- backup` for a companion. Keep the separator before application arguments.

## Verify the handoff

- Compare the full SHA in `orchard status records --json` with the frozen branch. Check `systemctl status catalog`, the loopback probe and existing content without logging private data.
- Verify a local snapshot, re-enable the backup timer and confirm a successful off-host backup and restore rehearsal. Preserve retention, encryption and recovery procedures.
- Update monitoring, timer dependencies and failure hooks that referenced the old units. Keep separate alerts for overdue backups, disk space and application health.
- Test a compatible push and verify that companion commands use the previous verified build during startup. Unfreeze the branch after checks pass. Retire old credentials after the fallback window.

If first activation fails, Orchard has no previous verified release. Keep pushes and timers stopped, stop Orchard management of that app and revert to the reviewed host generation with the previous launcher and intact roots. Check schema compatibility and restore data offline if necessary. Verify the service and backups before re-enabling one controller.

After two distinct releases, `orchard rollback records` can restore the previous executable. **Rollback does not restore data.** A candidate can write before its health check succeeds. Plan incompatible schema or backup format changes separately with a verified backup and an application-specific recovery procedure.
