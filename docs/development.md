# Development

Use Node.js 24, Python 3.11+ with tomllib, pnpm 10, Git and Nix with flakes. The pinned development shell supplies them. The package manager's install step uses the committed lockfile.

```sh
nix develop --builders ''
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm e2e
pnpm dev
```

Vite serves the [operator interface](ui-brief.md) on loopback, starting at port 5173. The development build loads `web/fixture.ts` in memory and opens directly in the application list. Reload to reset the synthetic state. Production uses the same-origin HTTP API and the controller socket. The web process loads either a dashboard key or a GitHub OAuth client secret from systemd.

The [reporting tests](../tests/api.test.ts) use synthetic GitHub responses and temporary SQLite databases. They cover separate token scopes, ordered deployment delivery, a lost creation response, a new stage arriving during check creation, retry delays and disabling and resuming Checks. The [engine tests](../tests/engine.test.ts) exercise status classification, rollback SHAs, local-only restarts and recovery. These tests require no live installation.

The GitHub sign-in test runs a local HTTPS server with a temporary certificate generated in memory by OpenSSL. Playwright intercepts GitHub authorization and the server uses a synthetic provider. No GitHub account or credentials are needed. Playwright checks sign-in, GitHub links, disconnection, session expiry, untrusted output and sign-out against a local production build with a synthetic controller. Workflow tests use the development client to cover search, themes, filters, a failed push and retry, rollback holds and journal polling. Inspect desktop and mobile screenshots in `test-results`.

## Code map

| Path | Responsibility |
| --- | --- |
| `src/manifest.ts`, `src/launch.ts` | TOML schema, grants and unprivileged release startup |
| `src/tasks.ts`, `src/schedule.ts` | Verified commands, schedule cursors and task recovery |
| `src/model.ts` | Shared contracts, branch IDs and text sanitization |
| `src/engine.ts`, `src/store.ts` | Durable app state, recovery, deployment outbox and check snapshots |
| `src/runtime.ts` | Git, Nix, systemd, health checks, metrics and journal |
| `src/router.ts` | Unprivileged HTTP forwarding and per-slot request counts |
| `src/github.ts`, `src/http.ts`, `src/oauth.ts` | App authentication, deployments, Checks, webhook, dashboard sessions and GitHub sign-in |
| `src/controller.ts`, `src/socket.ts`, `src/rpc.ts` | Scheduling, versioned Unix protocol and SSH bridge |
| `src/cli.ts` | Standalone SSH client with no npm runtime dependencies |
| `web/fixture.ts` | Synthetic in-memory client for development |
| `web/main.ts`, `web/state.ts` | Browser session, navigation, polling, filtering and action tracking |
| `web/views.ts`, `web/dialogs.ts`, `web/html.ts` | Interface, keyboard dialogs and escaped rendering |
| `nix/` | Host module, evaluation example and disposable VM test |

## Release checks

```sh
nix flake check --no-build --all-systems --builders ''
nix build .#cli .#server --no-link --builders ''
node tests/socket-smoke.ts
node tests/router-smoke.ts
node tests/local-smoke.ts
```

The Unix smoke test uses a temporary socket. The router smoke test uses temporary loopback ports, streams an in-flight request across a switch and verifies 500 successful requests during 40 switches. The local smoke test requires a local daemon, free loopback port 18797 and native build support. It starts only the packaged dashboard with a random temporary credential, checks session persistence and logout across process restarts and builds disposable SHA-1 and SHA-256 Git flakes. Remote builders are disabled. On some older Nix versions the local bare Git fetcher emits a cache HEAD warning. The smoke test checks the actual executable output. Look for a successful exit and verification of both formats.

On an isolated Linux machine with KVM, run `nix flake check -L --builders ''`. To run just the VM on x86-64 use `nix build -L .#checks.x86_64-linux.lifecycle --builders ''`. The VM creates its own Git fixture, drives real builds and systemd restarts, checks failed application startup, persistence, previous-release rollback and GC roots. A separate branch tests a managed TOML service, manual backup and pre-deployment task. A custom service runs backup and admin commands during startup to verify that they fail before the first promotion and use the verified release during the next activation. A separate client runs continuous HTTP requests through a blue-green switch, failed build, failed readiness check, controller restart and rollback. The test requires every response to come from a healthy revision. The evaluation check covers a GitHub-backed configuration with a separately owned service, shared and dedicated Caddy routes, dashboard OAuth, optional Checks, blue-green ports and runtime credential paths. Evaluation alone cannot establish Linux runtime correctness.

### GitHub rehearsal

With explicit authorization, exercise a disposable test repository and GitHub App before production use. Observe an authenticated push, a duplicated delivery, rapid successive updates, failure, rollback, a missed event, temporary reporting failure and eventual status delivery. Use a fresh application directory, a test-only credential manager and synthetic data.

For a rehearsal without public ingress, replay push records from the test App's delivery API through the webhook handler. Preserve numeric delivery IDs as decimal strings when requesting details, since they can exceed JavaScript's safe integer range. Use the original delivery GUID for deduplication and verify the original signature against the replay bytes. If the signature fails, the replay cannot establish authenticity. Test direct delivery through the intended HTTPS proxy separately.

### Direct webhook delivery

1. Use the test App and confirm that HTTPS works with certificate verification enabled. Through Orchard's Caddy route, an unsigned `POST /github` should return 403 with `Invalid signature` and `GET /github` should return 404. On a shared host, verify the dashboard still loads and an unauthenticated same-origin JSON `POST /api/v1` returns 401. On a standalone webhook host, expect 404 for `GET /` and `POST /api/login`.
2. Push a harmless change to the configured branch. Look for HTTP 202 in the App's delivery history. A 202 confirms receipt only. Check that Orchard verified the branch tip and that GitHub shows a successful deployment for the same SHA.
3. Redeliver the push from GitHub after the first deployment finishes. Check for the same delivery GUID and another 202. Confirm the original deployment is still current, no new attempt appeared and no reports remain pending.
4. If using temporary ingress, restore and verify the App's original webhook URL before closing the tunnel and removing the test listener.

### Reporting verification

- Compare each GitHub-backed deployment or rollback with the local attempt in `orchard deployments NAME --json`. Check that `payload.orchard` matches its ID and that the SHA matches. Multiple attempts can share a SHA. A restart should leave GitHub unchanged.
- Check the [status mapping](operations.md#github-reporting) for success, a broken build and an interrupted attempt. A failure should leave the preceding successful deployment active. A successful rollback should report the restored SHA and deactivate the prior success.
- With [Checks enabled](setup.md#optional-github-checks), verify the run's `external_id`, SHA, conclusion, stage timings and dashboard link when configured. Confirm that delayed Checks do not delay deployment statuses. A fast check can first appear as completed.
- Simulate a lost creation response in the synthetic tests and reopen SQLite. Verify the queues drain and the original remote objects are reused. This covers the tested retry scenarios. See [delivery limits](architecture.md#github-consistency) for cases where duplicates remain possible.

## Dependency changes

After dependency changes, commit the updated pnpm lockfile with the fixed-output hash in `flake.nix`. To refresh it, temporarily set the dependency hash to an empty string, run a local server build and use the reported actual SHA-256 hash. Rebuild with the pinned hash and verify both packages. The server copies only Hono and its Node adapter as runtime dependencies. Update that install phase if the backend dependency graph changes. Format with `pnpm exec prettier --write src tests web *.ts` and `nixfmt flake.nix nix/*.nix`.
