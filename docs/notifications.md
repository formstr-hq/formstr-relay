# Relay notifications

The optional notification API and worker share the relay's PostgreSQL database. Both switches default to false. The API uses the relay's Redis rate limiter and NIP-98 replay claims. Delivery and job recovery work independently of Redis.

## Before enabling

1. Run the existing migrations (`pnpm db:migrate` with the same DB settings as the relay). Compose runs them in `nostream-migrate`. Apply the additive migration before enabling capture on any writer. The migration creates subscriptions, an event-ID outbox and jobs. It does not scan old events.
2. Set the relay's public `info.relay_url` correctly for NIP-98. Set `NOTIFICATION_CORS_ORIGIN` to the exact browser origin if cross-origin calls are needed. Configure trusted proxy IPs and the remote IP header in relay settings when applicable.
3. Use a current, authoritative Nail directory. Confirm that its imports and changes are up to date, including revocations, and that the bridge resolves the same addresses. An old directory snapshot can return stale holders. Check both Nail services from the worker network before cutover.
4. Supply the following settings through the deployment secret manager or an untracked environment file. Use HTTPS or a protected internal network. Never expose the internal routes or bearer keys to the browser.

| Setting | Process | Purpose |
| --- | --- | --- |
| `NOTIFICATIONS_ENABLED` | relay and worker | Enable API and capture on every writer |
| `NOTIFICATION_WORKER_ENABLED` | worker | Enable matching and delivery |
| `NAIL_MAIL_SERVICE_URL` | both | Nail mail-service origin, without a path |
| `NAIL_MAIL_SERVICE_KEY` | both | Mail-service `INTERNAL_KEY` bearer credential |
| `NAIL_API_URL` | worker | Nail nostr-bridge send service origin, without a path |
| `NAIL_API_KEY` | worker | Bridge send bearer key |
| `NAIL_FROM_ADDRESS` | worker | Optional sender on a domain the bridge serves |
| `FORMSTR_FRONTEND_URL` | worker | Formstr origin, defaults to https://formstr.app |
| `NOTIFICATION_CONCURRENCY` | worker | 1–64 delivery loops, default 5, plus one matching loop |
| `NOTIFICATION_MAX_ATTEMPTS` | worker | 1–100 claims including the initial one, default 5 |

### Nail contracts

The [Nail mail-service internal router](https://github.com/formstr-hq/nail/blob/2c748e6603bdc3262da5455d5da3c8d428d84c93/mail-service/src/account/internal.ts) accepts `GET /internal/addresses?pubkey=<lowercase-hex>` with `Authorization: Bearer <INTERNAL_KEY>`. It selects active addresses with active holders. The relay uses the authenticated account's hex key. No interactive signature or direct mailbox database access is needed. This key also authorizes other Nail operations. Restrict network access through a gateway allowing only GET on this path and `/health`. Keep the send credential separate.

The provider checks [directory readiness](https://github.com/formstr-hq/nail/blob/2c748e6603bdc3262da5455d5da3c8d428d84c93/mail-service/src/app.ts) first. Both requests share a five-second deadline. A response of `{"addresses":[{"pubkey":"<hex>","nip05":"alice","domain":"example.org"}]}` becomes a normalized, unique list. The relay excludes the bridge alias `_smtp` and discards unrelated fields. Empty results mean subscription required. Missing readiness, invalid data, holder mismatches and request errors mean eligibility unavailable.

The [Nail bridge](https://github.com/formstr-hq/nail/blob/2c748e6603bdc3262da5455d5da3c8d428d84c93/nostr-bridge/src/send-service.ts) accepts bearer-authenticated `POST /v1/send` with `to`, `subject`, `text`, optional `html` and optional `from`. The deadline is ten seconds. Only HTTP 202 with `published: true` records publication. No inbox delivery guarantee is available.

## API

Mount point is `/api/notifications`. Every operation requires a fresh signed kind-27235 event in `Authorization: Nostr <base64 JSON>`. Include exactly one `u` tag for the absolute public HTTP URL including any query, one uppercase `method` tag and, for a nonempty body, one `payload` tag with the SHA-256 hex digest of the exact bytes. Use a unique nonce tag for otherwise identical calls within a second. Clock skew is limited to 60 seconds. Replay checks fail closed. Send uncompressed JSON up to 16 KiB. IP and account limits use the existing limiter with budgets of 120 and 60 per 60-second period respectively.

| Method | Relative route | Result |
| --- | --- | --- |
| GET | `/types` | Registered types and channels |
| GET | `/eligibility` | `eligible`, `mailAddresses` and `reason` |
| GET | `/subscriptions` | Caller-owned subscriptions, including disabled ones |
| PUT | `/subscriptions` | Create or update by account, type, resource and channel |
| DELETE | `/subscriptions/:id` | Disable and keep the registration and job history |
| POST | `/subscriptions/:id/test` | Empty body, 202 with a queued job ID, at most one per minute per subscription |
| GET | `/subscriptions/:id/status` | Enabled state, counts and latest attempt or publication |

For example, replace the placeholders before signing this PUT body.

```json
{
  "type": "form.response.received",
  "resourceId": "30168:<form-signer-hex>:<d-tag>",
  "channel": "email",
  "recipient": "alice@example.org",
  "enabled": true
}
```

Publish the signed form to this relay before registration. The relay verifies the current visible kind-30168 definition, signer and exact identifier. If the account differs from the form signer, first registration requires a second fresh signed kind-27235 event from the form key. Build the settings object first. Sign the following tags with empty content and add the resulting event object as `form_authorization`. Finally sign the full request with the account key.

```js
[
  ["u", absolutePutUrl],
  ["method", "PUT"],
  ["a", settings.resourceId],
  ["account", accountHex],
  ["payload", sha256Hex(utf8(JSON.stringify(settings)))]
]
```

Keep settings key order unchanged. The server retains the account-resource mapping. The proof and keys stay out of the job data. Subsequent updates by that account can omit the proof. Only the selected address from the account's active list is accepted. Use DELETE or set `enabled` to false without a recipient to disable even during a Nail outage. No custom HTML, template, title or nonempty config is accepted.

Errors have the shape `{"error":"CODE"}`. A bad signature or replay gives 401 `UNAUTHORIZED`. Invalid resources or an empty address list give 403 `FORBIDDEN_RESOURCE` or `SUBSCRIPTION_REQUIRED`. A different owner's subscription is hidden with 404. Invalid input includes 400 `INVALID_RECIPIENT` and `UNSUPPORTED_NOTIFICATION_TYPE`. Limits give 429 `RATE_LIMITED`. Temporary failures include 503 `ELIGIBILITY_UNAVAILABLE` and `AUTH_UNAVAILABLE`.

## Delivery, operations and extension

The event repository uses a single PostgreSQL statement with INSERT RETURNING to write accepted event IDs into the outbox. Disabled and unrelated writes take the ordinary path. There is no email, lookup or matching on the ingestion path. Keep the outbox schema available while capture is enabled. A database failure rolls back the statement. Outbox records reference the original event, so keep event retention longer than the maximum expected worker outage. Deleted, expired, quarantined or purged sources are skipped and logged.

Matching takes a row lock with SKIP LOCKED. It verifies the event, requires exactly one canonical form reference for kind 1069, and checks receipt time and signed time against activation at their respective precisions. An enabled update preserves activation. Re-enabling rotates the activation identifier. Jobs and outbox removal commit together. The unique key covers notification type, source event ID and subscription. Only the public name tag or identifier and receipt time go into the template context.

At delivery, the worker passes the subscription's resource ID to the template. Both email formats link to `/r/<form-pubkey>/<encoded-identifier>` on the configured Formstr origin. The URL contains only the public form coordinate. Formstr retrieves access keys through the signed-in account for encrypted responses. The relay never decrypts responses. Identifiers equal to `.` or `..` or containing `%` fall back to `/dashboard/my-forms` because the browser or router can change their meaning.

The worker uses 90-second leases and token-guarded completion. It rechecks the active registration and Nail eligibility for each attempt. A removed address skips the job. Temporary failures use exponential backoff with jitter capped at one hour. HTTP 408, 425, 429, 5xx and transport failures retry. Permanent send failures and exhausted retries are terminal. A crash or timeout after Nail accepts a request can cause a duplicate. Delivery is at least once with deduplicated jobs.

Monitor outbox age, failed jobs and the oldest overdue job. The worker records a heartbeat after all loops poll successfully. Compose marks a stalled worker unhealthy independently of the relay's `/healthz`. SIGINT and SIGTERM stop new polls and drain active work. Keep terminal rows for deduplication and audit. Inspect ambiguous sends before requeuing a failed job. An operator can reset one reviewed failure with a bound job UUID.

```sql
UPDATE notification_jobs SET status='pending', attempts=0, last_error=NULL,
  next_attempt_at=now(), updated_at=now()
WHERE id=$1 AND status='failed' AND published_at IS NULL;
```

Register each rule and template together in `src/notifications/registry.ts`, as in `{ rule: formResponse, template: formTemplate }`. The registry uses the rule's notification type as the key for both. The registered kinds drive capture on all writers. The rule selects resource IDs, filters subscriptions and produces a small safe context. On each delivery attempt, the worker looks up the current template by the job's notification type. Keep new templates compatible with contexts already queued, or drain those jobs before deploying an incompatible change. The test-only second rule demonstrates sharing the same engine, storage, worker and providers.

## Cutover

1. Deploy the migration and code with both switches off. Confirm the frontend can sign the generic API calls. Existing forms-specific clients need a route and payload update.
2. Verify Nail access and choose a handoff window. Pause new submissions for affected forms during the transition if a gap is unacceptable. Drain the previous pipeline, record unresolved event IDs, then stop its scheduled jobs and any other mail sender. Confirm no older worker remains active.
3. Enable capture on every writer, keep the worker off and have owners register through the new signed API. There is no automatic import of private settings or historical responses. Resume submissions after registration.
4. Enable the worker. Use `pnpm build && pnpm notifications:worker` with the relay DB settings or `docker compose --profile notifications up -d --build nostream notification-worker`. Queue a test, verify published status and submit one new form response. Check the mailbox separately.
5. For rollback, stop and drain this worker first. Reconcile pending and uncertain publications before restarting the old sender. Disable capture before removing the migration. Rolling back drops the new tables.

## Tests

Run `pnpm build:check`, `pnpm check:all` and `pnpm test:unit`. To include PostgreSQL integration coverage, set `NOTIFICATION_TEST_DATABASE_URL` to a disposable PostgreSQL database whose name ends in `_test`. The tests run migrations and use a temporary schema. Local HTTP fixtures exercise Nail requests without publishing real mail.
