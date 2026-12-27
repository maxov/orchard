# Operating Orchard

## Web interface

Choose **Continue with GitHub** and authorize the sign-in app with an approved account that has two-factor authentication enabled. An installation configured for key access instead prompts for its operator access key. The browser handles the session cookie. Only the theme and list or grid preference are saved locally. Sign out from the sidebar. On a phone, open the sidebar with the top-left button.

- **Applications** shows the systemd service state, current verified commit and latest deployment separately. A failed push can leave a healthy service running. Select a name to compare the previous release and upstream tip. Open the latest outcome for stages, errors and build output.
- **Deployment activity** counts attempts by local start date, including restarts. The chart covers the displayed applications and includes today. Select 7, 14 or 30 days. Hover over a day or focus the chart and use the arrow keys for daily totals. Only the latest 50 attempts per application are available.
- **Deployments** searches across apps. Use the same tab inside an application to narrow the search. Links from GitHub statuses and checks to an Orchard attempt survive sign-in. The detail expires when the attempt leaves local history.
- **Service logs** follows a journal tail by cursor. The dashboard keeps up to 500 lines in the open view. Pausing scrolling leaves polling active. Build output belongs to the selected deployment and retains up to 200 lines. Use journald for complete retained service logs.
- **Actions** are in each application's three-dot menu. Check the target, operation and effect before confirming. Redeploy reads the configured branch again, even when requested from an old attempt. Follow the new attempt through verification. Rollback holds the observed tip. It does not restore application data. Restart and resume preserve the hold.

Visible pages refresh every four seconds and poll service logs every two seconds. If the connection drops, the dashboard keeps the last snapshot visible and retries. Press `r` to refresh, `/` or `Cmd/Ctrl K` to search, `[` to toggle navigation and `?` for shortcuts. Use arrow keys and Enter to open a search result and Escape to close a dialog.

## CLI

Use [application manifests](manifest.md) to declare jobs and commands. Run `orchard jobs NAME` to see tasks on the verified release, `orchard run NAME TASK` to start one, and `orchard status NAME --json` for recent outcomes. Pausing automatic deployment leaves scheduled jobs enabled.

```sh
orchard host add prod --ssh web01
orchard host add lab --ssh lab-nixos
orchard host list
orchard host use prod
orchard list --host lab --json
orchard status notes
orchard deployments notes
orchard logs notes -f
orchard build-logs notes -f
orchard deploy notes
orchard watch notes --sha "$(git rev-parse HEAD)" --timeout 600
orchard restart notes
orchard rollback notes
orchard pause notes
orchard resume notes
```

Host entries contain aliases only. The first becomes the default. Adding the same name replaces its alias. `--host` overrides the active host for one command. Configuration lives at `$XDG_CONFIG_HOME/orchard/hosts.json` or `~/.config/orchard/hosts.json`. Authentication, ProxyJump, agents and host key verification remain with OpenSSH. Never disable host verification to fix a connection failure.

For Bash or Zsh, load `eval "$(orchard completion bash)"` or `eval "$(orchard completion zsh)"` after initializing completion. In Fish use `orchard completion fish | source`.

Commands infer the app from origin's GitHub SSH or HTTPS URL. Specify the name when two services share a repo or when using a custom Git hostname. Within the matching repo, `watch` follows local HEAD. Elsewhere it uses the last observed branch tip. Use `--sha` with a full commit ID to watch a specific revision. The default timeout is 3,600 seconds.

`deploy`, `restart` and `rollback` queue work. Check `orchard deployments NAME` for the resulting attempt. `watch` follows a SHA and ignores restarts. It can report a previous result for the same SHA, for example if a requested redeploy cannot read the branch. Check `orchard status NAME` for sync errors. Pause and resume update automation immediately.

`logs` reads service output. `build-logs` reads the newest attempt, which can change while following. A rollback or restart has no build output. Both accept `-f` to poll every second. Streaming commands accept `--json` for newline-delimited updates.

| Watch exit | Meaning |
| --- | --- |
| 0 | Target verified |
| 1 | Attempt failed |
| 2 | Input, protocol or connection error |
| 3 | Superseded |
| 4 | Paused or held |
| 124 | Deadline elapsed |

A skipped commit can be recognized from recent webhook receipts or local Git ancestry. Without evidence of a result, watch may wait until its deadline. A failed retry can return 1 even while an earlier verified release of the same SHA is still serving. Check the current service indicator as well.

## GitHub reporting

The controller reports each deployment and rollback for a GitHub repository. Restarts appear only in local history. A push that never becomes an attempt, such as a duplicate or a tip skipped while paused, creates no deployment or check.

| Event | GitHub deployment status | Optional check run |
| --- | --- | --- |
| Orchard selects a revision for an attempt | `queued` | Queued |
| Fetch, build, activation, verification or restoration in progress | `in_progress` | In progress |
| Verified release committed | `success` | Success |
| Build or verification failed and no recovery remains outstanding | `failure` | Failure |
| Fetch, start, activation or traffic switch failed, attempt interrupted, or recovery still required | `error` | Failure with an infrastructure error title |
| Attempt superseded before promotion | `inactive` | Cancelled |

Orchard classifies failures by stage. For example, a Nix build that fails because the builder is out of space still reports `failure`. Both failure categories appear as **Failed** locally. A new success marks this app's previous reported success in the same repository and target inactive. Failures leave it in place.

The pending count combines unsent deployment updates and pending check runs. Checks use the latest snapshot, so short attempts may appear already complete. GitHub can lag behind the host. Use `orchard status NAME` for the local decision and `orchard status NAME --json` for full SHAs, attempt IDs and the pending count (`reporting`). A successful deployment records verification at promotion time. It does not monitor ongoing availability.

## Blue-green services

The service panel shows the selected slot and its CPU and memory use. `orchard logs NAME` includes both units, with application messages labeled by slot. Check `systemctl status orchard-router-NAME orchard-blue-NAME orchard-green-NAME` if the stable endpoint is unavailable. An inactive spare slot is normal. The traffic switch commits the release before drain completes. If cleanup needs to retry, keep both units intact and check the controller and router journals.

Redeploy, restart and rollback all start the inactive slot. A failed candidate leaves the current route in place. Pause can supersede an automatic attempt until the traffic switch. Rollback holds and reporting rules are the same as for ordinary releases.

## What to do when a push fails

1. Check `orchard status NAME`. **Verified** is the committed launcher, **Upstream** the most recently observed branch tip, and **Latest** the last attempt. During activation the service may temporarily run a candidate. CPU is the sampled change in systemd CPU time as a percentage of one core. Memory is the unit's current accounted usage.
2. Check `orchard build-logs NAME` and `orchard logs NAME -f`. Missing `flake.lock`, a mismatched output or no executable indicates a packaging error. Check the selected branch, flake attribute, bin name and server architecture. For startup failures check PID stability, loopback binding, redirects and missing credentials. Increase the timeout for legitimately slow startup.
3. A failed build leaves the old process alone. Failed startup triggers automatic restoration. If the verified service is active, fix the branch and push again. For transient build infrastructure problems, use `orchard deploy NAME` after repair. It forces the current branch tip. If a restore failed, the controller retries and blocks competing operations. Check the unit, data permissions, mounts and available space first.
4. If the new release passed verification but has a defect, check schema compatibility and the previous SHA before `orchard rollback NAME`. This tests the previous rooted release and swaps the two on success. Orchard holds the branch tip seen during rollback. When offline it uses the last observed tip or outgoing revision. A different tip can deploy automatically. A successful deployment from the branch clears the hold, including a successful forced retry. Another successful rollback replaces the hold. A failed attempt, restart or resume preserves it.
5. Use `pause` for an indefinite freeze. Orchard still tracks upstream and accepts manual actions. An automatic in-place activation already underway runs to completion. Blue-green checks for a pause again before switching traffic. `resume` requests reconciliation. `restart` retests the verified executable without fetching or changing versions.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No event | GitHub App installation, subscribed Push event, exact branch, delivery status, webhook secret, endpoint and TLS. The controller also checks at startup and every five minutes by default. |
| Cannot read branch | `journalctl -u orchard`, installation access, App ID, system clock, connectivity, CA certificates and branch existence. Git errors are intentionally terse to avoid exposing credentials. |
| GitHub updates pending | Check Deployments write permission, rate limits and target repository access. A retry after an ambiguous network timeout can duplicate a remote status. Pending counts include optional check updates. For `GitHub check deferred`, verify Checks write permission on the installation. Check retries run independently of deployment statuses. Let pending checks drain before disabling `githubChecks` or revoking permission. |
| GitHub sign-in error | Check the exact HTTPS callback, client ID and secret, numeric account ID, 2FA status and outbound GitHub connectivity. Start over in the same browser if a sign-in expires. Verify that the proxy preserves cookies and the Origin header. |
| Key sign-in error | Check the dashboard key and systemd credential path. Eight failures in a minute temporarily throttle key login. Restart `orchard-web` to load a rotated key. |
| No SSH access | Verify `ssh web01 id`, group membership after a new login and `command -v orchard-rpc` on the server. Avoid banners on noninteractive stdout. |
| Dashboard down | The CLI and controller work independently. Check `systemctl status orchard-web` and the private proxy. |
| Controller down | Running services can continue serving while the controller is down. After a reboot, blue-green needs the controller to restore routing. Check `journalctl -u orchard` and `systemctl status orchard-app-NAME`. For custom runtimes substitute the actual unit. |

Rotate credentials in the secret manager and restart the consuming unit. The App key belongs to `orchard`, webhook secret to `orchard-hooks`, and dashboard key to `orchard-web`. Use the application service for runtime secrets. Keep old GitHub credentials valid until the replacements work.

## Revoke all dashboard sessions

An ordinary restart preserves sessions. To sign everyone out, stop the dashboard and clear its dedicated systemd state directory. This briefly interrupts dashboard access. The controller and hosted applications continue running.

```sh
sudo systemctl stop orchard-web
sudo systemctl clean --what=state orchard-web
sudo systemctl start orchard-web
```

## Backups and recovery

Exclude `/var/lib/orchard-web` from backups and restores. Restoring an older session database can reinstate a signed-out session before its expiry.

- Back up persistent data off-host. Use the application's snapshot mechanism, especially for a live SQLite database. Test an isolated restore. Exclude Git and build work directories.
- Back up the host configuration, secrets through their proper manager and `/var/lib/orchard/db.sqlite` using SQLite's online backup mechanism. Preserve the matching store closures or a trusted binary cache. A GC root keeps a local output reachable but provides no off-host copy. The operational database contains private logs and metadata.
- For offline maintenance pause the app, wait for any active operation, disable any scheduled job grants for the maintenance window, stop its timers and unit, and preserve owner, permissions and data. Never run two writers against the same directory. Restore the database and data with their original ownership. When copying SQLite files directly stop all writers first and include WAL files. Restore the current and previous store paths and roots before restarting the controller.
- A reboot discards candidates. On startup the controller repairs release pointers from SQLite and restores interrupted activation. If a current pointer exists without a corresponding database entry it stops for investigation. Check mounts and recover the database before trying again. Do not remove GC roots to clear an error. If no consistent state survives, rebuild on a clean host from a reviewed compatible branch and restore app data before the first launch.
- Removing an app from Nix preserves its database entry, state and roots. After a deliberate retirement, verify that no units or companion jobs remain, archive the data and then retire the matching roots, credentials and user directories. Never hand those directories to a different app.
