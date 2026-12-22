# Pending digest recovery hold

Live digest delivery stays stopped while a recovery marker is pending or unreadable. Clearing that marker is an owner decision. A raw key delete is not the release path.

The marker names one decision, shaped like `2026-08-03:HOLD_ALL_DARK_PERIOD`. The release records one reviewed choice:

- `no_catch_up` — cancel the named owed rows, then clear the marker. The next edition does not include them.
- `short_edition` — leave the named owed rows in place and clear the marker. The owner has accepted a bounded next edition. This call sends nothing.
- `full_drain` — leave the named owed rows in place and clear the marker. The owner has accepted that a later delivery may include the reviewed owed set. This call sends nothing.

Every choice writes the owed-cancel receipt to the append-only owner ledger before the marker is deleted. A call without a valid owner assertion is refused and the marker stays.

## 1. Read the hold

`GET /admin/digest-shadow` with the operator key. Confirm the rehearsal is ready and `pending_catch_up_status` is `pending`. Note `decision_id` from the recovery marker. Do not delete the marker from the key-value store.

## 2. Dry-run the owed cancel

`POST /admin/owed-cancel` with the operator key. Omit `dryRun`, or set it to `true`. Name the subscribers and the `firstOwedAtFrom` floor that bound the review. The response `matched` count is the figure the release must repeat. Delivered rows are not candidates.

## 3. Capture a preview

Open `GET /admin/next-digest-preview` for the same subscribers. That page sends nothing and advances no delivery state. The scheduled rehearsal captures edition previews with delivery, state advancement and receipt writes disabled; use that capture when the question is what a held digest would have contained.

## 4. Release

`POST /admin/desk/recovery-hold/release` from the Desk service, server to server. Send `Authorization: DeskAssertion` and `X-Desk-Request-Id`, with the assertion action `recovery-hold` bound to this path and the exact body bytes.

```json
{
  "decision_id": "2026-08-03:HOLD_ALL_DARK_PERIOD",
  "choice": "no_catch_up",
  "owed_cancel": {
    "subscriberIds": ["account:example"],
    "firstOwedAtFrom": "2026-08-01T00:00:00.000Z",
    "reviewed_matched": 2
  }
}
```

`reviewed_matched` must equal a fresh count of that same scope. A mismatch is refused and the marker stays. On success the response is `marker: "cleared"` and includes the owed-cancel receipt. Read `GET /admin/digest-shadow` again and confirm the pending recovery is absent before the next scheduled delivery.

## One-command operator CLI

`tools/digest_recovery_hold.mjs` automates steps 1–4 using operator-supplied secret files (no hardcoded paths or secrets):

```sh
# Dry-run preview (read-only; separates eligible vs. quarantined subscribers)
CITYSCROLL_ADMIN_KEY_FILE=<admin-key-file> \
  node tools/digest_recovery_hold.mjs

# Execute sanctioned ES256 DeskAssertion release and verify post-state
CITYSCROLL_ADMIN_KEY_FILE=<admin-key-file> \
CITYSCROLL_DESK_SIGNING_KEY_FILE=<signing-key-jwk> \
CITYSCROLL_DESK_POLICY_FILE=<policy-json> \
  node tools/digest_recovery_hold.mjs \
    --choice no_catch_up \
    --apply \
    --confirm <decision_id>
```

When eligible owed subscribers exceed the 50-subscriber per-call cap, `no_catch_up` cancels earlier batches via `POST /admin/owed-cancel` and passes the final batch (≤ 50) to `POST /admin/desk/recovery-hold/release`. After clearing the marker, the CLI confirms `GET /admin/digest-shadow` returns `pending_catch_up_status: "absent"` and `GET /admin/desk/release/summary` returns `chain_intact: true`.
