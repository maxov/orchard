# Connecting the first application

## Prepare GitHub

1. Under developer settings, create a GitHub App for your account or organization. Use a private installation if only that account needs it. No OAuth user authorization, callback or per-repository workflow is needed.
2. Grant repository **Contents — read** and **Deployments — read and write**. Keep the required metadata read permission. Subscribe only to **Push**. Install the App on selected repositories. Protect each deployment branch with review and any required CI checks.
3. Enable webhooks, choose JSON and keep TLS verification enabled. Use `https://orchard.example.org/github` for a shared dashboard host or `https://hooks.example.org/github` for the standalone host in the README. Set a freshly generated high-entropy webhook secret. A ping gets HTTP 204. Pushes accepted for reconciliation get 202. A delivery attempted before the server is ready can be redelivered later.
4. Generate the App's private key. Record the numeric App ID, distinct from the installation ID. Put the PEM, the webhook secret and, for key-based sign-in, a separate random dashboard access key in your secret manager. Use at least 32 random bytes encoded as hex for each text secret and avoid leading/trailing whitespace. Provision root-owned 0400 files before starting their units. Pass **string paths** through Nix. Never use a Nix path literal or `builtins.readFile` for the contents.
5. Apply the [host example](../README.md#install-on-nixos). Check delivery history, `journalctl -u orchard-hooks -u orchard` and `orchard status notes`. Push a harmless change. Verify GitHub shows the same SHA as `orchard deployments notes`.

Orchard checks [webhook signatures](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) over raw request bytes. A new push for a configured repository and branch schedules a fresh branch lookup. HTTP 202 means the controller accepted the delivery. Duplicates and unmatched refs can also get 202. Signed non-push events and branch deletions get 204. The webhook cannot select the revision to build or request a rollback. The listener caps bodies at 5 MiB. Scheduled reconciliation covers missed or oversized pushes.

The controller signs short-lived JWTs and looks up each repository's installation. It requests separate [installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) for Git and deployment reporting. It uses [GitHub deployments](https://docs.github.com/en/rest/deployments/deployments) with the exact commit, `auto_merge=false` and `required_contexts=[]`. **Orchard does not wait for checks or GitHub environment approval.** Enforce review and CI before updates reach the branch. The app's `target` sets the GitHub environment name and defaults to `production`. Orchard sends `production_environment=true` even for custom names such as `staging`. Give apps in the same repository distinct targets if they represent different environments.

[Deployment statuses](https://docs.github.com/en/rest/deployments/statuses) include the application URL when `domain` is set and an attempt link when the dashboard is enabled with a domain. GitHub receives those hostnames and the target name. See [GitHub reporting](operations.md#github-reporting) for the status mapping and retry behavior.

### Optional GitHub Checks

To show deployment results alongside a commit's other checks, grant the deployment GitHub App **Checks — read and write** for the repository and approve the permission change on the installation. Enable reporting for each app that needs it.

```nix
services.orchard.apps.notes.githubChecks = true;
```

Orchard uses a separate single-repository token for [check runs](https://docs.github.com/en/rest/checks/runs). Keep the existing Push subscription. For GitHub repositories, Orchard publishes one check per deployment or rollback attempt on the selected SHA. Local file repositories and restarts skip reporting. The check shows the app, target, trigger, stages and timings through the deployment decision. An enabled dashboard with a domain adds a link to the attempt. Build logs, commit messages and raw errors stay out of the check output.

Checks are off by default. They report on attempts after Orchard selects a branch tip or rollback release. Avoid requiring this check before merging to the deployment branch, since a pull request may never trigger an Orchard deployment. Use Orchard's Redeploy action to retry the current branch tip. Orchard does not handle GitHub check rerun events. Let pending checks finish before turning this option off.

## GitHub sign-in

Register a dedicated [GitHub OAuth App](https://github.com/settings/applications/new) for the operator dashboard. Keep the deployment GitHub App separate. For a dashboard at `https://orchard.example.org`, set that URL as the homepage and `https://orchard.example.org/auth/github/callback` as the authorization callback. Leave the device flow disabled. Provision the client secret as a root-only runtime file. Never commit it or pass it through Nix as a value.

On a trusted machine signed in as the intended operator, use `gh api user --jq .id` to check the numeric account ID. Replace both example identifiers below. Remove `dashboard.passwordFile` when enabling OAuth. Every allowed ID has full operator privileges.

```nix
services.orchard.dashboard = {
  enable = true;
  domain = "orchard.example.org";
  oauth = {
    clientId = "YOUR_CLIENT_ID";
    clientSecretFile = "/run/keys/orchard-oauth";
    allowedUserIds = [ 12345 ];
  };
};
```

Orchard requests only `read:user`. It checks the [authenticated user's numeric ID and two-factor status](https://docs.github.com/en/rest/users/users#get-the-authenticated-user) on each new sign-in. GitHub may reuse a logged-in browser session. Enabling 2FA is required, but GitHub may not prompt for a second factor on every visit. A missing status, a failed profile check or a failed [token revocation](https://docs.github.com/en/rest/apps/oauth-applications#delete-an-app-token) prevents sign-in.

Use a dedicated HTTPS hostname. Disable access logging of callback query strings at every proxy. The generated Caddy route uses `log_skip /auth/github/callback`. Before allowing public traffic, test an approved account and a denied account, confirm sign-out, and check that an unauthenticated same-origin JSON POST to `/api/v1` returns 401. Keep a separate SSH recovery path.

## Dashboard sessions

Both sign-in modes keep sessions across `orchard-web` restarts and host reboots. Sessions expire 12 hours after sign-in, even with continued activity. A new session at the ten-session limit evicts the oldest one. A GitHub sign-in still in progress must start over after a restart.

Changing the dashboard origin, sign-in method, access key, OAuth client ID or secret, or GitHub allowlist invalidates all sessions when the service loads the change. Operators can also [revoke all sessions](operations.md#revoke-all-dashboard-sessions) without changing credentials.

## Networking

The dashboard serves the interface and API on the same origin. Without a domain, use key sign-in at `http://localhost:7979` over the [SSH tunnel](../README.md#install-on-nixos). If you change `dashboard.port`, use that port on both ends of the tunnel. Opening the page as `127.0.0.1` instead of `localhost` will fail the Origin check. With a dashboard domain configured, use its HTTPS origin.

| Endpoint | Default | Intended access |
| --- | --- | --- |
| Webhook | `127.0.0.1:7980/github` | Public HTTPS through a reverse proxy |
| Dashboard | `127.0.0.1:7979` | SSH tunnel or dedicated HTTPS |
| CLI | `orchard-rpc v1` | Existing SSH account in group `orchard` |
| Application | `127.0.0.1:PORT` | Your chosen reverse proxy |

Orchard's Caddy integration is off by default. With `caddy.enable = true;`, Caddy proxies each configured application domain and the enabled dashboard's domain. A public DNS record and listener can expose the dashboard. Keep access-key deployments private through an SSH tunnel or restricted ingress.

For a shared OAuth dashboard and webhook hostname, set `services.orchard.github.webhookDomain = "orchard.example.org";` to match `dashboard.domain`. Caddy forwards only `POST /github` to the webhook listener, stripping cookies and authorization headers. Other methods on `/github` get 404. All other paths stay with the dashboard, including `/auth/github/callback`. A dedicated webhook host returns 404 for all other paths and lets you keep the dashboard private.

Configure DNS, TLS and firewall access separately. Keep each deployed application on its own origin. With your own proxy, set `caddy.enable = false;`, preserve the request body and GitHub headers, and match `dashboard.domain` to the dashboard's HTTPS hostname. Keep loopback ports private. [Check direct delivery](development.md#direct-webhook-delivery) before relying on it.

## Application contract

Optionally add an [application manifest](manifest.md) for runtime arguments, environment defaults, health checks, storage requirements, scheduled jobs and manual commands. Commit regular files `flake.nix` and `flake.lock` at the root. Expose one package for the server architecture with a runnable `bin/NAME`. A minimal Node HTTP application can use the following flake.

```nix
{
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  outputs = { nixpkgs, ... }:
    let
      system = "x86_64-linux"; # or aarch64-linux
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      packages.${system}.default = pkgs.writeShellScriptBin "notes" ''
        exec ${pkgs.nodejs_24}/bin/node ${./server.mjs}
      '';
    };
}
```

```js
// server.mjs
import { createServer } from 'node:http'
const server = createServer((req, res) => {
  res.end(req.url === '/health' ? 'ok' : 'Hello from notes')
})
server.listen(Number(process.env.PORT), process.env.HOST)
process.on('SIGTERM', () => server.close())
```

Run `git add flake.nix server.mjs`, `nix flake lock` and `git add flake.lock`. Verify `nix build --no-update-lock-file --no-accept-flake-config .#default --builders ''` on the target platform. Commit the files. Use public or otherwise builder-readable inputs. Submodules, LFS downloads and credentials for private flake inputs are outside the fetch contract. SHA-256 repositories use a tracked tree export with no Git metadata, so avoid requiring `self.rev` there.

Run in the foreground, log to stdout/stderr and shut down on SIGTERM. HTTP services must bind the supplied loopback address and return 2xx on the health path without redirecting. A worker can omit port and domain. Generated units block the `connect` system call by default, including connections to local services. Set `allowOutbound = true;` if the application must initiate connections. This filter alone does not isolate all network traffic. A steady PID is the startup signal when there is no HTTP probe.

## Blue-green deployments

Use this strategy for an Orchard-managed HTTP service that can safely run two versions at once. For example, to keep Caddy pointing to port 4320 while Orchard replaces the service, configure the following in your host module.

```nix
services.orchard.apps.notes = {
  repo = "example/notes";
  domain = "notes.example.org";
  port = 4320;
  deploymentStrategy = "blue-green";
  healthCheck = "/health";
  drainTimeout = 30;
};
```

Reserve three distinct loopback ports. Caddy or your own reverse proxy always targets `port`. The two processes receive `HOST=127.0.0.1` and different `PORT` values, by default 4321 and 4322 here. Override `bluePort` and `greenPort` if needed. Orchard checks for collisions among its configured ports. Check other host services and firewall rules yourself. Keep the backend ports private.

The candidate must stay running and answer three consecutive loopback probes with HTTP 2xx. Probes start about one second apart when responses are fast. Leave enough time in `healthTimeout` for startup and all three responses. The health path should check genuine readiness. Failed candidates receive no traffic from the router. After a successful switch, requests already in progress may finish on the old process until the drain deadline. Requests still running at the deadline can be interrupted when the retiring service stops. This router supports ordinary HTTP request and response streams. Choose the restart strategy for WebSockets, HTTP upgrades, applications requiring trailers, custom runtime services and workers.

Both slots use the same application account, state directory, environment and credentials. Allow capacity for two processes and confirm that database migrations, locks and scheduled jobs tolerate overlap. A readiness probe cannot undo application writes. Keep singleton or incompatible workloads on `restart`. A first deployment has no serving release. Changing strategies, rebooting the host or restarting the router can briefly interrupt service. Schedule the initial host change accordingly.

## Module reference

All options are under `services.orchard`. The [module](../nix/module.nix) defines the full schema. Run Git and Nix commands as an unprivileged user.

| Host option | Default and purpose |
| --- | --- |
| `enable`, `dashboard.enable`, `caddy.enable` | All default to `false`. Enable each component you need. |
| `package` | Orchard server package for the host platform, including the SSH bridge |
| `reconcileSeconds` | Branch check interval, 10–86400 seconds, default 300 |
| `github.appId`, `github.privateKeyFile`, `github.webhookSecretFile` | Positive App ID and runtime secret paths required if any repository uses GitHub |
| `github.port`, `github.webhookDomain` | Hook listener port 7980 and optional Caddy hostname |
| `dashboard.port`, `dashboard.domain` | Dashboard port 7979 and optional HTTPS hostname. A domain is required for OAuth. |
| `dashboard.passwordFile` | Runtime path for key sign-in. Choose either this or `dashboard.oauth` when enabling the dashboard. |
| `dashboard.oauth` | [GitHub sign-in](#github-sign-in) settings `clientId`, `clientSecretFile` and nonempty `allowedUserIds` |
| `apps` | Attribute set of configured applications, empty by default |

Each `apps.NAME` accepts the following. Use a stable identifier beginning with a lowercase letter, followed by lowercase letters, digits or hyphens, at most 19 characters.

| Option | Default and purpose |
| --- | --- |
| `repo` | Required `owner/repository` or trusted absolute `file:///var/lib/...` test repository |
| `branch`, `target` | `main` and GitHub environment `production` |
| `githubChecks` | Publish a GitHub check run per deployment attempt. Defaults to `false` |
| `package`, `executable` | `default` flake attribute and `NAME` binary basename |
| `port`, `domain` | Optional unique port ≥1024 and DNS hostname. A domain defaults to a stable port in 20000–29999. An HTTP check requires a port |
| `healthCheck`, `healthTimeout` | Loopback path, required for blue-green, with a 3–300 second startup budget, default 20 |
| `deploymentStrategy` | `restart` (default) or `blue-green` |
| `bluePort`, `greenPort` | Blue-green only. Defaults to `port + 1` and `port + 2` |
| `drainTimeout` | Maximum seconds to wait for old requests before stopping the service, 1–300, default 30 |
| `environment` | Nonsecret string attributes only. Leave `HOST` and `PORT` to Orchard when using a port |
| `credentials` | Attribute set of credential names to absolute runtime paths. Read files in `$CREDENTIALS_DIRECTORY` |
| `environmentFile` | Optional systemd environment file path for applications that require it |
| `allowOutbound` | False. Enabling permits connections including local services |
| `memoryMax`, `cpuQuota` | `"1G"` and `100` percent of one core |
| `storage.directory`, `storage.user` | Existing directory directly under `/var/lib` and optional dedicated existing system user with matching group. Custom paths must already be writable by that user. Orchard preserves ownership |
| `storage.requiredFiles` | Additional required basenames in the state directory, even without a manifest |
| `jobs.NAME` | Approve a [manifest job](manifest.md) with independent `credentials`, `environment`, `allowOutbound` (default false) `maxTimeout` (default 600 seconds) and `onFailure` service names |
| `commands`, `beforeDeploy` | Allowed manual command names and exact allowed pre-deploy arguments. Disabled by default |
| `runtimeService` | Existing non-root systemd service without suffix. Requires `restart`. Configure environment, credentials, limits and sandboxing on that service |
| `runtimeCommand` | Exact first argument that starts a custom `runtimeService` through `runtimePackage`, such as `"serve"`. Defaults to `null` for verified releases only |
| `runtimePackage` | Read-only package providing `bin/<executable>`. Assign it to the [existing service module's package option](migration.md#existing-stateful-services). All other invocations use the verified release |
| `launcher` | Read-only `bin/orchard-run` package for direct unit configuration |

For example, a worker that calls an external service could use the following declaration.

```nix
services.orchard.apps.relay = {
  repo = "example/notifications";
  branch = "stable";
  package = "worker";
  executable = "notify";
  environment.LOG_LEVEL = "info";
  credentials.api_key = "/run/secrets/relay/key";
  allowOutbound = true;
  memoryMax = "256M";
  cpuQuota = 50;
};
```

Ordinary services own `/var/lib/orchard-app-NAME` (0700), also the working directory and `STATE_DIRECTORY`. Their state is independent of the source checkout, build and service lifetime. Do not reuse an old app's name for an unrelated repository.
