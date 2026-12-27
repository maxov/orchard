# Orchard dashboard

The dashboard gives an operator the same application controls as the SSH CLI. It shows what is running, what happened to a deployment and which actions are available. App definitions, runtime settings and GitHub permissions are managed outside the dashboard. See the [operator guide](operations.md#web-interface) for everyday use.

## Reading the dashboard

- **Applications** shows the sampled systemd state, current verified release and latest attempt together. A running unit may have a failed latest deployment. On narrow screens the list keeps the verified revision and latest outcome visible. Open the app to see CPU and memory usage. The service indicator reflects systemd activity. HTTP probes run during verification. For blue-green apps, the service panel identifies the serving slot.
- **Overview** separates the current and previous verified releases from the last observed upstream commit. Pause, rollback hold, recovery, sync errors and pending GitHub reports have distinct indicators. Pending counts cover [deployment statuses and optional checks](operations.md#github-reporting).
- **Deployment activity** groups retained attempts by local start date over 7, 14 or 30 days. On the applications page, filters also narrow the chart. Restarts count here even though Orchard keeps them local. The chart flags potentially incomplete totals.
- **Deployments** searches across apps or within one app. Each attempt has a trigger, SHA, timeline, outcome and build output. A deployment link appears after GitHub assigns a deployment ID. Follow a link from a GitHub status or check back to `/#/apps/NAME/ATTEMPT_ID`. Sign-in preserves the route. A link can outlive the 50 attempts retained per app.
- **Service logs** follows journald independently of the build log. The browser retains the latest 500 service lines in the open view. An attempt retains up to 200 build lines. Both views support search and automatic scrolling.

## Actions

The app menu shows available operations. The confirmation dialog names the app, target and host. The dashboard follows accepted work in subsequent snapshots. If the result cannot be confirmed, inspect the attempt history before retrying.

| Action | Effect |
| --- | --- |
| Redeploy | Read the configured branch and retry its tip, including while paused. Selecting an older attempt does not pin that revision. |
| Restart | Restart and verify the current release without rebuilding. Blue-green starts that release in the inactive slot and switches after verification. |
| Roll back | Try the previous verified release. On success, swap releases and hold the observed branch tip. Application data stays changed. |
| Pause | Suspend automatic promotion. Continue branch tracking and allow manual actions. An in-place activation already underway can finish. |
| Resume | Request a branch check and resume automation, preserving the rollback hold. |

The UI disables release actions during pending work, deployment, recovery or publication. Restart requires a current verified release. Rollback requires a previous one. Pause and resume remain available during a build. The controller checks requests independently of the UI.

## Browser integration

The production client uses the [shared model](../src/model.ts) and [dashboard HTTP API](../src/http.ts). Send same-origin JSON POSTs with `Content-Type: application/json`. The server checks the exact Origin and caps API bodies at 4 KiB.

| Endpoint | Use |
| --- | --- |
| `/api/login` | The configured mode accepts an operator key or starts a GitHub OAuth flow. The response header `X-Orchard-Auth` on API requests identifies the mode. |
| `/auth/github/callback` | GitHub redirects the browser here with a GET in OAuth mode. The server verifies the flow and redirects to the saved route. |
| `/api/v1` | Send the query itself, such as `{"op":"list"}`. The server handles the versioned socket envelope. Request a selected build log with the attempt ID in `list.log`. Poll service logs with `logs` and the last journal cursor. |
| `/api/logout` | End the browser session and clear the cookie. |

The browser handles the HttpOnly session cookie. Only theme and list/grid preferences go into local storage. Session expiry prompts sign-in again. A transient connection failure leaves the last snapshot visible while the client retries. Render repository text and logs as untrusted data.

## Testing

Use the [development fixture](../web/fixture.ts) and [Playwright scenarios](../tests/dashboard.spec.ts) described in [development](development.md). Check keyboard access, quick search, light and dark themes, mobile layouts, disconnection and sign-in links. Follow a failed push through identifying the still-running release, inspecting the failure, requesting a retry and verifying its result.
