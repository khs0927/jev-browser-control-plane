# Mobile Work Gateway: Remote Read-Only Repository Inspection

The **inspect_repository** MCP tool reads only the repository configured in `REPOSITORY`; callers cannot supply an arbitrary repository or URL.

It returns repository visibility, the reviewed Git ref/SHA, current GitHub branch HEAD, whether the reviewed SHA still matches, whether dispatch prerequisites are met, and up to five recent workflow-dispatch run statuses. It never starts GitHub Actions.

## Operational safety

* Changes are staged in a feature branch and Draft PR. No automatic merge or production Worker deployment.
* The existing `create_task`, `get_task`, and artifact APIs are unchanged.
* Updating a Worker does **not** automatically update ChatGPT's discovered tool catalog; reconnect or refresh tool discovery after deploying.
* Compare `current_head_sha` with `reviewed_sha` before any future task. Deployment must pin the reviewed commit through the existing audited process.
* Continue using `browser_check` and `gateway_tests` as the existing E2E baseline, subject to Actions quota.
* GitHub API calls still require configured read permissions. No new GitHub Actions minutes are consumed by this inspection tool.

## Activepieces risk found (2026-10-14)

The older enabled `MOBILE-GPT-WORKER-DISPATCH-V1` flow accepted a request-supplied `worker_gateway_url`, while its HTTP action attached privileged authorization-header templates, allowed redirects and used an unauthenticated webhook trigger. This creates a possible credential-exfiltration route if secrets are configured.

The flow was paused during review. Do not re-enable it unchanged. The isolated draft `REVIEW-ISOLATED-MOBILE-DISPATCH-20261014-1914-V1` restricts the destination in its validation step but still needs its HTTP step and target endpoint verified; it is NOT production ready.

Safe follow-up: pin HTTPS host and exact API path in step configuration, deny redirects, remove unrelated credentials, authenticate the inbound trigger, use task-type allowlisting, enforce owner/audience checks, and test rejection cases before publishing.

## OAuth upgrade v0.3.0 (2026-11-28)

Problem: ChatGPT installs ended in a blank `{"error":"request_rejected"}` page, and every reconnect needed a full manual Allow round-trip.

Root causes found:

* The Worker collapsed every OAuth failure (expired consent cookie, wrong-browser POST, upstream state mismatch, token errors) into one catch-all `request_rejected` with no redirect and no log.
* Consent is cookie-bound (`__Host-oauth-consent-*`, 10 min, single use) and the GitHub hop adds a second binding cookie. A POST from another browser/context is refused by design, but the user only saw the opaque error.
* `@cloudflare/workers-oauth-provider` was pinned at 1.2.1, before the ChatGPT `private_key_jwt` negotiation fix (1.2.2), the refresh `invalid_grant` fix that un-sticks clients (1.2.4), the CIMD outage-resilience fix (1.3.0), and the CIMD grant-revocation fix (1.4.0).

Changes:

* Bumped `@cloudflare/workers-oauth-provider` 1.2.1 to 1.4.0 (package.json + package-lock, integrity hash updated).
* New `src/oauth-consent.ts`: `rememberConsent()` (30-day remembered approvals, owner subject) and `authFailure()` (safe redirect when the client redirect was validated, local text otherwise, 500 for unknown failures, error-type-only logging).
* `src/worker.ts`: GET `/authorize` skips the Allow page when a remembered approval exists and goes straight to the GitHub owner hop; POST approves with `remember`; all three OAuth routes map errors through `authFailure()`; outer catch no longer returns `request_rejected`. Health/MCP/service versions bumped to 0.3.0.
* New `tests/oauth-consent.test.ts` covering the mapping. `CONSENT_SECRET` (32+ chars) added to `Env` and documented in `wrangler.jsonc` comments.

Deploy notes:

* Set the `CONSENT_SECRET` Worker secret before deploying (e.g. `wrangler secret put CONSENT_SECRET`), 32+ random characters. Without it the flow still works but shows the Allow page every time.
* Merge via the normal reviewed-SHA process, update `MWG_REVIEWED_SHA`, run `mobile-work-deploy`. CI runs `npm run check` + `npm test`.
* After deploy, open the ChatGPT plugin and refresh its tool list so the new catalog is picked up.
