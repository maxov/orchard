# Architecture and trust boundaries

## Processes

```text
GitHub   → POST /github → orchard-hooks  → /run/orchard/hooks   → orchard
operator → SSH          → orchard-rpc v1 → /run/orchard/control → orchard
browser  → HTTPS        → orchard-web    → /run/orchard/control → orchard

orchard → SQLite, GitHub App, Git, Nix and systemd
```

Only the root controller writes the deployment database. It holds an exclusive flock for its lifetime. A single in-process worker per app serializes commands, with independent workers for separate apps. An administrative action while another operation is in progress is rejected except for pause and resume. Pushes coalesce into one pending branch check. Each delivery identifier and its scheduling hints commit together. The most recent 4,096 delivery IDs are kept. A duplicate within that window schedules no work. A late push with a new ID can prompt a check but cannot select an old revision. Each app also keeps up to 32 recently received SHAs to help the CLI recognize skipped commits.

The public Hono process can write only to the hints socket using group `orchard-hooks`. The dashboard process and SSH users in group `orchard` can operate all configured apps and read their logs. Both sockets have mode 0660 under root-owned `/run/orchard`. They use newline-delimited JSON with `v: 1` and a `q` field. The hints socket accepts only a push record in `q`. The control socket takes a query from [model.ts](../src/model.ts).

```jsonl
{"v":1,"q":{"op":"list"}}
{"v":1,"q":{"op":"logs","name":"notes"}}
{"v":1,"q":{"op":"rollback","name":"notes"}}
```

The SSH CLI also supports `{"op":"policy","name":"notes"}` on the control socket for preflight checks. The response includes grants, credential names and limits for one configured app. Credential paths, secret values and host environment variables stay out of the response. The HTTP API excludes this operation. The controller repeats policy checks on the fetched manifest before building.

Replies carry `v` and either `data` or `error`. The remote command is constant. Input never becomes shell text or a systemd unit supplied by the client. The dashboard and CLI poll journald through the controller using a cursor. The controller requests up to 100 entries at a time. These views are bounded tails, so high-volume bursts can skip lines. Use journald directly for complete retained logs.

## Commit protocol

Branch checks and manual deploys use the following sequence. Rollback selects the previous rooted release and reads the branch only to establish a hold. Restart reuses the current verified release. Both skip fetching and building.

1. Read the configured branch with Git using a repository-scoped installation token for GitHub. Record the tip independently of the current release. Automatic checks skip a paused app, a held SHA, or a current or failed specification (repository, SHA, package and executable). A fetch failure does not set the failed specification. If the branch lookup fails, store a sync error without creating an attempt.
2. Fetch the exact SHA with the matching Git object format. Verify Git HEAD and require tracked, regular flake files. SHA-1 builds use a shallow Git flake. SHA-256 builds use a tracked tree export. Run Nix with lockfile changes and flake config acceptance disabled. Require one output and an executable. Create a direct root in `/nix/var/nix/gcroots/orchard/NAME` before dropping the temporary output link.
3. If another check is pending, refresh upstream before automatic activation. A different tip or a pause supersedes the build. If that refresh fails, the restart strategy can still activate the previously observed SHA. Blue-green checks again before switching and discards the candidate if the sync error persists.
4. For the default restart strategy, persist recovery intent before changing `/run/orchard-candidates/NAME/candidate`. Restart just the configured unit. Require the same nonzero main PID, active systemd state and optional HTTP 2xx without following redirects. A worker must remain running. This is a brief in-place restart. A candidate can receive real traffic and modify real data before verification.
5. On activation or verification failure discard the candidate and verify the previous current release again, or stop a failed first installation. A failed restoration retains recovery intent. On success commit current, previous, history and outgoing status in SQLite with a pending pointer-update flag. Atomically publish the verified binary at `/var/lib/orchard-releases/NAME/current`, clear the candidate, finish the pointer update, then prune obsolete roots. Companion jobs always use the verified path.
6. Stop-post recovery and startup repair interrupted switches. A crash before commitment cannot promote the candidate. A crash after commitment completes publication of the verified release. With the restart strategy, a service can start from its verified disk pointer without the controller. A prolonged outage during activation may require operator intervention if recovery itself cannot run.

### Blue-green commit protocol

A dedicated `orchard-router-NAME` service runs as `or-NAME` on the stable loopback port. It reads a root-controlled selector at `/run/orchard/NAME.route` for each request and can forward only to the configured blue or green backend. The router exposes in-flight counts on a private Unix socket. It has no access to Orchard management, release credentials or the database. The controller is the only process that changes the selector.

Before starting the candidate, the controller persists recovery intent, links the inactive slot to the candidate under `/run/orchard-candidates/NAME` and starts that slot. It checks the same PID and three consecutive successful responses and rechecks automatic work for a pause or superseding push. On failure it discards the candidate. On success it atomically replaces the selector and commits the serving slot, verified releases and report in SQLite. Only then does it publish the companion binary, drain requests assigned to the old slot and stop its unit. A pending publication blocks new deployments. Cleanup retries preserve the committed decision.

Recovery uses the slot from SQLite. Interruption before commit restores the prior selector, even if traffic had just switched. Interruption after commit finishes publication and retirement. An ordinary controller restart leaves a healthy serving process in place. On a cold boot the controller rebuilds volatile links and rechecks the committed slot before routing traffic. Until a slot is selected the router returns 503.

### Application manifests and tasks

The Git identity reads the exact commit's regular `orchard.toml` blob and runs an isolated TOML parser. The controller checks the bounded result against the host's static policy before building. The normalized manifest lives with the release in SQLite. Rollback and restart recheck the stored release against current grants. Management snapshots omit the manifest and grants.

The controller atomically publishes root-owned JSON launch plans beside the verified, candidate and slot links. A plan contains the executable path, arguments, public defaults and required state files together. The non-root launcher checks files and replaces itself with the executable. Existing custom units keep using the binary links.

For each approved task the host creates a fixed systemd oneshot. The controller persists a running record before publishing its temporary plan and starting that unit. Only the verified binary is selected. After interruption, recovery stops any outstanding task and records it as interrupted before allowing further work. The v1 control socket accepts a `run` request with an application name and task name. The HTTP dashboard and webhook listener cannot initiate tasks.

### Storage

SQLite uses WAL and synchronous FULL. Every stage is recorded as it starts. History keeps 50 attempts per app, with up to 200 recent build lines each. This is operational state for a single host. Do not put it on shared storage or run additional controllers. Back up app data separately.

## GitHub consistency

Each local stage or outcome commits with its reporting intents in SQLite. GitHub delivery runs asynchronously. Deployment updates for an app are sent in order. A failed update delays subsequent updates for that app. Retries use exponential backoff from five seconds to 15 minutes, extended by GitHub retry or rate-limit reset headers.

Only one GitHub deployment ID is bound to each local attempt. When retrying creation without a bound ID, Orchard searches for the attempt UUID in `payload.orchard` among the first 100 deployments returned for that SHA. An ambiguous response can still lead to duplicate deployments or statuses. Pending work can outlive local history. Monitor disk space and pending counts.

A webhook alone creates no deployment. Once Orchard selects a SHA and starts an attempt, it queues the [GitHub status sequence](operations.md#github-reporting). Rollback creates a new deployment on the restored SHA. Restart and local file repositories skip both reporting paths. On success Orchard explicitly deactivates only the previous success tracked for the same app, repository and target. Cleanup after commitment does not change the reported outcome.

Optional GitHub Checks use an independent SQLite queue and retry schedule per app. Until a terminal update succeeds, each attempt retains its latest stage snapshot and any bound remote check ID. `external_id` is the local attempt UUID. The summary includes timings through the deployment decision and excludes the subsequent blue-green drain. A slow request cannot clear a newer snapshot. A fast attempt may first appear as a completed check. The conclusion is `success`, `cancelled` for superseded attempts, or `failure` for either failure category. After an ambiguous creation the worker searches the commit's runs for the GitHub App and attempt UUID before creating another check. Disabling Checks pauses delivery of outstanding snapshots until re-enabled.

## Security model

- Only install reviewed Orchard builds and host modules. The controller has root authority over systemd and release metadata, handles GitHub credentials and communicates with GitHub. It accepts local commands only. The dashboard has no access to root, the deployment database, the journal group or the App key. Its compromise still grants operator privileges via its socket.
- The host loads secrets through systemd credentials. Dashboard sign-in uses either GitHub OAuth or a random access key. GitHub mode requires an allowlisted numeric ID and verified account 2FA status. The web process keeps up to 256 pending flows in memory for ten minutes and binds each to a Secure, HttpOnly, SameSite=Lax browser cookie. The PKCE verifier stays on the server. It exchanges a single-use code, reads the profile and requires successful token revocation before issuing a session. Both modes use a Secure, HttpOnly, SameSite=Strict cookie, a fixed 12-hour lifetime and exact Origin checks for JSON writes. The web process stores up to ten sessions in its own SQLite database at `/var/lib/orchard-web/sessions.sqlite` in a private directory (0700). Each row contains an issuance sequence, SHA-256 hash of a random cookie value, expiry and a keyed digest of the dashboard origin and sign-in policy. Startup removes expired sessions and sessions that no longer match the policy or credential. The listener binds IPv4 loopback. Use a dedicated browser origin and a trusted TLS proxy. Keep key-based management private.
- Each app has a Git identity (`og-NAME`), a builder (`ob-NAME`) and a runtime (`orchard-app-NAME` or declared custom user). Subprocesses drop supplementary groups. Git receives only a short-lived, single-repository contents credential in its private process environment. The builder can read that app's checkout. It gets neither the credential nor the runtime's secrets. Never make these users Nix trusted users.
- Repository code runs with the privileges of its application and any companion jobs that execute it. Protect branch pushes accordingly. Custom runtime modules must enforce a non-root user, group and sandbox. Regular units limit privileges, tasks, memory, CPU and writes. Generated runtime services block the `connect` and `io_uring_setup` system calls by default. Apps allowed to connect can also reach local endpoints. These are defenses for trusted applications on one machine, not hostile tenant isolation.
- Trust the Nix daemon, sandbox, caches and system administrators. Private source and output paths in the Nix store can be read by local users. Do not commit secrets, include secret values in Nix settings, or print credentials. Prefer credential files to environment variables. Redaction of common token patterns and terminal controls is best effort. No automatic filter can reliably identify arbitrary application secrets. Limit journal access and retention. Browser clients must render logs as text.
- Never run a branch's NixOS module as part of application deployment. Pin any application-owned module in the infrastructure review cycle. Keep backups and schema compatibility independent of rollback.
