# Recipient delivery trust

The send boundary consults two independent facts before any subscriber or
transactional mail, and refuses delivery when **either** holds. The facts have
separate authorities, separate storage, and separate lifecycles, so one changing
never clears the other.

## The two facts

| Fact | Table | Authority | Lifecycle |
| --- | --- | --- | --- |
| Provider suppression | `recipient_suppressions` (0036) | The mail provider's suppression export, folded in by reconciliation | A refresh adds/updates rows; a recipient absent from a later export is lifted (never deleted) |
| Operator hold | `operator_recipient_holds` (0038) | An operator decision | Recorded with its own date, reason, and provenance; a provider refresh or lift never reads or writes this table |

Recipient identities are stored only as the sha256 hex digest of the normalized
address. The address itself never lands in the database.

`deliveryHoldForRecipient(db, email)` in
[`worker/src/lib/recipient_suppression.mjs`](../worker/src/lib/recipient_suppression.mjs)
reads both facts and returns a hold when either is active. Every send boundary —
the single-watch signup, the pack signup, the account sign-in, the digest and
rollup sends, and any product-intake consumer — calls this one boundary. The
private Desk read model unions the same two authorities.
Authenticated `GET /admin/delivery-holds` reads those facts for the live subscription
roster. It does not write a second roster, release a hold, or send mail. A missing
read, a stale reconciliation, or an ambiguous provider row is not eligible.
`view=summary` returns counts only. Addresses are omitted from query strings.

`operator_recipient_holds` is **read-only** from the worker. The operator owns the
write side; this repository formalizes the schema (`CREATE TABLE IF NOT EXISTS`,
so applying it over an existing production table is a no-op) and the read boundary.
No backfill or apply is performed by application code.

## Provider suppression refresh

The existing 08:00 UTC production event reads the complete provider export each day.
A valid unchanged export refreshes the check time. Missing pages, invalid entries,
duplicates, an empty list, possible lifts and reactivations leave the old timestamp
in place. Review those cases through the operator command. Failure is visible in
the scheduled event and the independent freshness check. No new timer or key is
needed. Preview and cost probes skip this work.

### Operator command

Reconciliation folds the provider's complete current suppression export into
`recipient_suppressions` with an idempotent dry-run/apply receipt that carries
counts only — never addresses.

Production (D1) runs through the admin route; always dry-run first and read the
counts before applying:

```
curl -sS -X POST "$WORKER_ORIGIN/admin/recipient-suppressions/reconcile?key=$ADMIN_KEY" \
  -H 'content-type: application/json' -d '{"mode":"dry-run"}'
# review the receipt counts, then:
curl -sS -X POST "$WORKER_ORIGIN/admin/recipient-suppressions/reconcile?key=$ADMIN_KEY" \
  -H 'content-type: application/json' -d '{"mode":"apply"}'
```

A local/provisioned SQLite database can be reconciled from an export fixture or
directly from the provider with
[`tools/reconcile_recipient_suppressions.mjs`](../tools/reconcile_recipient_suppressions.mjs)
(dry-run by default; `--apply` writes):

```
node tools/reconcile_recipient_suppressions.mjs --input export.json --db local.sqlite
RESEND_API_KEY=… node tools/reconcile_recipient_suppressions.mjs --from-provider --db local.sqlite --apply
```

## Freshness watchdog

`evaluateSuppressionFreshness` checks the age of the last successful
reconciliation against a declared maximum (`SUPPRESSION_RECONCILE_MAX_AGE_MS`,
default seven days). A never-run or stale authority, and a failed reconciliation,
are raised through the repository's ops alert routing (guard
`recipient-suppression-freshness`, desk-routed by the emergency-only notification
policy). The mail watchdog surface (`GET /admin/reliability/mail`) runs this check
and includes the freshness status in its response.

## Enrollment instrumentation

Every signup decision records a bounded, privacy-preserving receipt
(`signup_decision_receipts`, 0039) linking route, time bucket, challenge and rate
decision, and welcome outcome. The receipt is keyed by a rotating pseudonymous key
(an HMAC of the actor under a per-window salt from the server secret): the same
actor collapses to one key within a window and to a different key across windows,
and the key cannot be reversed without the secret. No raw IP, no address, and no
stable identifier is stored, and only counts and buckets ever leave the worker.

Two ceilings feed temporary containment (`enrollment_containment`, 0039):

- **Per-route accepted volume** (`ENROLLMENT_ACCEPTED_BUDGET`): when accepted
  signups on a route cross the ceiling in a window, the route is placed under
  containment.
- **Transactional-mail budget** (`TRANSACTIONAL_MAIL_BUDGET`): when welcome sends
  for the window reach the budget, all routes are contained.

Containment is a bounded, self-expiring refusal (`ENROLLMENT_CONTAINMENT_TTL_MS`,
default one hour) of further accepts on a route, recorded with an explicit expiry.
It sits after the verified challenge and the per-actor rate limit, so it catches
distributed traffic — many actors, one route — that no single-actor limit would
stop. It is never an address or network ban, and it does not weaken the verified
challenge, the single opt-in, or the suppression authority. Crossing either
ceiling also raises an ops alert (`enrollment-accepted-volume`,
`transactional-mail-budget`).

The default budgets are starting points; tune them per environment from the
observed baseline.

## Provider daily quota and verification

The hourly reliability watchdog reads Resend account usage, including inbound and
outbound email. At 80% it records a warning in Desk. At 100% it records an
exhausted quota. An unavailable provider reading records a separate finding and
fails the watchdog. These routine alerts follow the existing Desk notification
policy. Welcome-volume containment continues to use its own local counter.

Authenticated GET requests to `/admin/reliability/mail-quota` return the live
daily count, limit, and reset time. An authenticated POST runs a fixed 80-of-100
drill, labels its Desk finding as a test, and omits it from the repair queue.
Supply an empty JSON object for a quota-only drill. An optional `recipient`
on the reserved `.invalid` domain also exercises the sender’s live hold lookup. The drill never sends mail, changes budgets,
or arms enrollment containment. A required D1 lookup that fails in production
stops delivery and can be retried.

## Owner decisions for a reviewed edition

Testing a reviewed edition and releasing it are two separate decisions, and only the
owner can make either. The Worker's contract lives in
[`desk_release_authorization.mjs`](../worker/src/lib/desk_release_authorization.mjs) and its
[ledger](../worker/migrations/0045_desk_release_authorization.sql).

**Nothing here can send as merged.** The deployed routes pass no edition reader, no mail
transport and no release operation, so a verified owner request is refused as
`not-activated`. With no owner policy the routes answer 404 and read no store. Wiring any
of the three is a separate reviewed change.

### Desk service contract

The Desk service signs one assertion per owner action and calls the Worker server to
server. The Worker holds only public keys.

| Part | Requirement |
|---|---|
| Transport | `Authorization: DeskAssertion <compact JWS>` and `X-Desk-Request-Id` (8 to 64 characters of `A-Z a-z 0-9 . _ -`). `POST` bodies are `application/json`. |
| Signature | ES256, header `typ` `desk-owner-assertion+jws`, `kid` naming a policy key. |
| Identity claims | `iss`, `aud` and `sub`. `sub` is the signed-in person's unique subject as verified by Desk, never an address typed or forwarded by a client. |
| Lifetime | `iat` and `exp`, at most 120 seconds apart. `jti` is accepted once. |
| Request binding | `act` (`review`, `test`, `release`, `audit-read` or `recovery-hold`), `htm`, `htu` (the path), `bod` (SHA-256 hex of the exact body bytes) and `rid` (the request id header). |
| Release only | `confirm`: `{ version, receipt, audience_count }` copied from the test result the owner is looking at, in an assertion issued after that test finished. |

| Route | Body | Result |
|---|---|---|
| `POST /admin/desk/release/review` | `{ edition_ref }` | `review_id`, a single-use `review_token`, `version_digest`, `audience_count`, `expires_at` (15 minutes). |
| `POST /admin/desk/release/test` | `{ review_id, review_token }` | One message to the configured owner inbox. Returns `test_receipt` and `authorizes_release: false`. |
| `POST /admin/desk/release/confirm` | `{ review_id }` | Releases the reviewed version once. |
| `GET /admin/desk/release/audit` | none | The private decision log and its chain check. Owner only. |
| `GET /admin/desk/release/summary` | none | Counts by action and outcome, review states and chain integrity. Operator key; no actor, request id, receipt or digest. |
| `POST /admin/desk/recovery-hold/release` | `{ decision_id, choice, owed_cancel }` | Records `no_catch_up`, `short_edition` or `full_drain` and the owed-cancel receipt, then deletes the pending recovery marker. `no_catch_up` cancels the named owed rows. The other choices leave them owed. No mail is sent. |

The version digest covers the sender, subject, both bodies, item ids, cadence, edition
time, the audience, and the consent and hold reading. The Worker recomputes it from its
own reading before a test and before a release; Desk never supplies the content or the
audience. A changed message, audience or hold, an outstanding delivery, a held or
unconfirmed audience member, a used or expired review, a replayed assertion and a second
claim are each refused. A delivery with no clear answer is recorded as uncertain and is
not retried. An operator key, a forwarded identity header, a cookie or a browser origin
never authorizes anything, and the older `/admin/digest-send-test` route no longer
delivers.

Every decision appends an event before the action and another on its result, refusals
included: the verified actor subject when there is one, UTC time, action, version digest,
audience count, request id, outcome and receipt. Events are hash-chained and the table
refuses updates and deletes. If an event cannot be written the action does not run. No
address, subject, body, token or assertion is stored.

### Owner policy

`DESK_OWNER_POLICY` is a Worker secret holding one JSON document: `schema`
(`desk-owner-policy.v1`), `issuer`, `audience`, exactly one `owner_subject`, one
`owner_inbox`, and one to four `keys` (`kid` plus a public P-256 `jwk`). A document with
more than one owner, a private key, or any missing part is treated as no policy. Its
values are operational and never belong in this repository, an issue or a pull request.

### Deployment verification

All checks are read-only or are refusals. None sends mail or needs a real approval.

1. Before the migration, record that the three routes above answer 404.
2. Apply migration `0045` and confirm the three tables exist and are empty.
3. With no policy set, confirm the owner routes still answer 404 and the audit table is
   still empty.
4. Confirm `POST /admin/digest-send-test` with `"live": true` answers 403
   `owner-authorization-required`.
5. Confirm `GET /admin/desk/release/summary` answers with `chain_intact: true`.
6. Once a policy is set: an unsigned request answers 401, a signed teammate 403, and a
   signed owner review 409 `not-activated`. Each leaves one denial event.

### Rollback

Remove the `DESK_OWNER_POLICY` secret. The owner routes return to 404 immediately and
nothing else changes, because no delivery path depends on them. To remove the code,
revert the change; the tables can stay, since nothing else reads them. Keep the audit
table rather than dropping it: it is the record. Restoring live delivery on the legacy
test route is a behavior change that needs its own review, not a rollback step.
