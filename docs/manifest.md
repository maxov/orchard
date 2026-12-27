# Application manifests

Commit an optional `orchard.toml` at the root of an application alongside `flake.nix` and `flake.lock`. The flake builds the executable. The manifest tells Orchard how to run it. The host NixOS configuration assigns permissions and resources. Applications without a manifest keep the existing deployment workflow.

## Minimal HTTP service

In the application checkout, run `orchard init` to create a starter file. It refuses to overwrite an existing file. Edit it to match your executable.

```toml
version = 1

[service]
command = ["serve"]
healthCheck = "/health"
```

Run `orchard validate` locally. Both commands work without an SSH host. Validation checks syntax and schema. The controller checks grants against its own configuration when deploying. The Nix packages supply Python 3.11+ for the standard library TOML parser. No Python packages or npm runtime dependencies are needed for the CLI.

On an [already configured host](setup.md), declare the app.

```nix
services.orchard.apps.notes = {
  repo = "example/notes";
  domain = "notes.example.org";
};
```

The package must provide `bin/notes` and accept `serve` as its first argument. Bind to the supplied `HOST` and `PORT`. A domain without an explicit port gets a stable loopback port derived from the app name in the range 20000–29999. Orchard checks collisions among configured ports. Check other services on the host and set an explicit port if needed. Caddy integration remains optional.

After installing the host declaration, run `orchard doctor notes` in the app checkout. Push the app branch and use `orchard watch`. Subsequent changes within approved permissions travel with the release. Grant changes require a reviewed host update.

## Check a deployment before pushing

Run `orchard doctor [app] [--host prod] [--json]` from the app root. Omit the name for a unique matching GitHub origin. The CLI checks the working copy of the manifest and both flake files, reads the selected host's policy over SSH and compares requirements locally. It never sends your local files or runs a build. Upgrade the host before using this command with a new CLI.

Exit 0 means the manifest passes these checks, 1 means preflight errors, and 2 means the command could not complete. Review warnings about uncommitted changes, branch selection, pauses, holds, inactive services and removing verified schedules. Check the actual release with `orchard watch`. Preflight cannot establish build success, DNS, available capacity, secret contents or database readiness.

## Stateful service with a backup job

Suppose `bin/records serve` requires an existing database, `records backup` makes a local snapshot, and `records offsite` uploads a snapshot.

```toml
version = 1

[service]
command = ["serve"]
port = 8081
healthCheck = "/health"
domain = "records.example.org"
credentials = ["session"]

[resources]
memoryMiB = 512
cpuPercent = 100

[storage]
persistent = true
requiredFiles = ["data.sqlite"]

[environment]
RECORDS_RETENTION = "14"

[jobs.offsite]
command = ["offsite"]
schedule = "0 */6 * * *"
timeout = "10m"
credentials = ["upload-key"]
outbound = true

[deploy]
strategy = "restart"
beforeDeploy = ["backup"]

[commands.backup]
command = ["backup"]
```

Grant access in the host configuration. Use a dedicated pre-existing non-root system account with a matching primary group. Restore the state directory with the correct ownership and mode before activation.

```nix
services.orchard.apps.records = {
  repo = "example/records";
  domain = "records.example.org";
  port = 8081;
  storage = {
    user = "catalog";
    requiredFiles = [ "data.sqlite" ];
  };
  environment.RECORDS_ORIGIN = "https://records.example.org";
  credentials.session = "/run/secrets/records/session";
  jobs.offsite = {
    credentials.upload-key = "/run/secrets/records/upload";
    environment.BUCKET = "records";
    allowOutbound = true;
    maxTimeout = 600;
    onFailure = [ "backup-alert.service" ]; # existing local alert unit
  };
  commands = [ "backup" ];
  beforeDeploy = [ "backup" ];
};
```

With `storage.user`, the state path defaults to `/var/lib/USER`. Set `storage.directory` for a different pre-existing directory. With neither option, systemd creates the managed state directory. The host can add Caddy reverse proxy directives with `proxyExtraConfig` when both Caddy and a domain are configured.

The optional host-only `onFailure` list names existing systemd services to start on a job unit failure. Keep an independent freshness monitor for missed runs and controller downtime.

The main service receives the session credential. Only the offsite unit receives the upload credential. Read credentials as files under `$CREDENTIALS_DIRECTORY`. Keep secrets out of Git, arguments, environment defaults, Nix values and output. Public environment values are visible in the application source or Nix store.

If switching from an existing unit, follow the [stateful migration precautions](migration.md). Preserve the service identity and data. Disable the old service and timers as part of a coordinated handoff. Never have both services writing to the same database. Keep the existing custom unit if it requires additional behavior the generated units do not provide.

## Version 1 reference

The manifest must be a regular UTF-8 file up to 32 KiB. Only `version = 1` is required. Unknown keys, duplicate definitions, invalid types, dates, floats and unsupported versions fail the deployment before the Nix build. Commands are arrays of up to 32 literal arguments to the configured executable. Omit the executable name. There is no shell, interpolation or command lookup. Omit `service.command` for a service that takes no arguments.

| Field | Meaning |
| --- | --- |
| `service.command` | Arguments used to start an Orchard-managed service, including either blue-green slot |
| `service.domain` | Optional lowercase hostname that must match the host assignment. Only the host creates a route |
| `service.credentials` | Optional exact set of service credential names. An empty list requires no service credentials. Omission retains the host bindings |
| `resources.memoryMiB` | Minimum acceptable host memory limit in whole MiB |
| `resources.cpuPercent` | Minimum acceptable host CPU quota in whole percent, with 100 representing one core |
| `jobs.NAME.outbound` | If specified, must match the host job's `allowOutbound` setting |
| `service.port` | Preferred HTTP port, 1024–65535. Requires a host-assigned port. The host port always wins and differences appear in the build log. Set Nix `port` to pin a particular value |
| `service.healthCheck` | Loopback HTTP path beginning with `/`. A host check takes precedence. Blue-green still requires a host check and slot ports |
| `environment` | Public string defaults shared with companion tasks. Use uppercase variable names. Host environment values override defaults. Runtime variables such as `HOST`, `PORT`, `PATH` and `CREDENTIALS_DIRECTORY` are reserved |
| `storage.persistent` | Optional acknowledgement of persistent app storage. Only `true` is supported |
| `storage.requiredFiles` | Relative regular files required in the working directory before starting a service or task. No symlinks, absolute paths or parent traversal |
| `deploy.strategy` | Optional requirement that must match the host's `restart` or `blue-green` strategy |
| `deploy.beforeDeploy` | Arguments for the **currently verified executable** after the candidate builds and before activation. The exact array must be approved by the host. Skipped for first install, rollback and restart. Failure blocks activation |
| `jobs.NAME` | Required `command` and `schedule`, optional `timeout` and `credentials`. Each name needs a matching host job. The requested credential names must match the job's grants exactly |
| `commands.NAME.command` | Manually invoked arguments. Each name must appear in the host's `commands` list |

Use up to 32 distinct job and command names, each beginning with a lowercase letter followed by lowercase letters, digits or hyphens, up to 32 characters. The name `constructor` is reserved. Job timeouts use integer seconds, minutes or hours with suffix `s`, `m` or `h`. Default 10 minutes, maximum one day and subject to the host's `maxTimeout` in seconds. Manual commands and before-deploy tasks have a fixed ten-minute timeout.

Resource requirements check configured limits and reserve no capacity. Host settings alone grant access and set the effective systemd limits. Install host support before pushing new fields because older controllers reject unknown keys.

A custom `runtimeService` retains its own launcher and job definitions. It can use the manifest's domain, port, probe and strategy declarations. Move to a managed service before enabling other runtime fields. An existing `runtimePackage` remains supported.

## Operating jobs

```sh
orchard jobs records
orchard run records backup
orchard run records offsite
orchard status records --json
```

Inside a matching checkout, use `orchard jobs` and `orchard run backup`. A run request starts a named task asynchronously. Check `orchard jobs` for its result. The status JSON includes up to 50 recent runs with timestamps, release SHA and outcome. No arbitrary arguments or unit names are accepted. Task output is suppressed. Use application-specific reporting for backup receipts and restore checks.

The controller evaluates numeric five-field cron in UTC, with wildcards, lists, ranges and steps. Sunday is 0 or 7. When both day fields are restricted, either can match. Missed times in the last 24 hours coalesce into one run per job, starting from the first release with that schedule. A manual job run counts toward that schedule. A failed run waits for the next occurrence or a manual retry. The controller must be running for scheduling.

Jobs, manual commands and deployments serialize per app. A paused app still runs scheduled jobs. Coordinate maintenance separately. Jobs run from the verified release under the app's account and use its state directory. They inherit public defaults and the host's public app environment. They do not inherit the service's credential bindings, environment file or outbound grant. A job can receive its own host-defined environment, credentials and outbound access. Manual commands and before-deploy tasks have no credential or outbound grants.

Trust the application with every permission granted to any of its tasks. These units share a user and application data. Protect the deployment branch and grant only the capabilities needed. A manifest can change the application code behind any approved command. It can also remove optional jobs or checks. Put mandatory file guards and health checks on the host and monitor backup freshness independently. Test restoration separately. A code rollback never reverses database changes.
