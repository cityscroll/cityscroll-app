# Develop with captured email

Use the mail sink in a local Worker with local D1 and KV state. It retains the
newest 200 messages, including their rendered content, recipients, headers
and any idempotency key. Captures can contain working sign-in, watch management
and unsubscribe links. Use fixture addresses and signing secrets, and keep the
local inbox private.

From the repository root, install the Worker dependencies with
`tools/install_worker_dependencies.sh`. Then run the following from `worker/`.

```sh
pnpm exec wrangler d1 migrations apply DB --local
pnpm exec wrangler dev --local --var MAIL_TRANSPORT:sink --var ANALYTICS_ENVIRONMENT:development --var CONFIRM_BASE:http://localhost:8787
```

For local watch signup, set a fixture `TOKEN_SECRET` in `worker/.dev.vars` and a
[documented Turnstile testing secret](https://developers.cloudflare.com/turnstile/troubleshooting/testing/),
and use the matching testing sitekey in the local form. The sink works without a Resend API
key. Run `make seed-pins` once with network access, then restore the Worker's
pinned build inputs if starting from a source-only checkout. The
[offline release inputs](../../ARCHITECTURE.md#building-blocks) own the cache
and pin-mode contract, and the Worker unit job in
[CI](../../.github/workflows/ci.yml) lists the exact hydration steps.

The existing `ALERTS_LIVE` gate still controls digest attempts. Set it to
`true` in the local sink environment to capture a digest; a rehearsal or
`ALERTS_LIVE=false` follows the existing delivery-free path.

## Read a capture

- `GET /__mail` returns a JSON array, newest first.
- `GET /__mail/<id>` returns one message as JSON.
- Open `/__mail/<id>?format=html` in the local browser to render its HTML in a
  sandbox. Text-only messages display as plain text.

Use the origin printed by Wrangler for these requests. The welcome's unsubscribe
link uses `CONFIRM_BASE`. Its management link uses the canonical site origin.
When testing management locally, take the link's path and query to the local
Worker so its fixture token stays local.

The inbox routes return 404 on production. Unset `MAIL_TRANSPORT` or set it to
`provider` for normal Resend delivery. A production Worker ignores `sink`, logs
a configuration finding once per isolate, and uses Resend.

## Write a mail test

Use [the in-memory sink](../../worker/test/helpers/mail_sink.mjs), which runs the
mail migration in SQLite. Spread `sink.env` into the fixture environment and
register `sink.close` for cleanup. Do not supply a provider key. Stub any other
network input and call the local handler or job directly. Use `sink.inbox(to)`
for counts and order, `sink.last(to)` for the latest message and `linksIn(message)`
to extract link URLs. The [watch scenario](../../worker/test/mail_sink_scenario.test.mjs)
covers signup, digest and unsubscribe. For a provider wire-format test, stub
`fetch` and assert on the captured request.

## Provider event simulation

Resend publishes `delivered@resend.dev`, `bounced@resend.dev` and
`complained@resend.dev` to simulate provider-side events. Each accepts a
`+label` before the `@`, such as `delivered+signup@resend.dev`. These addresses
are for intentional provider-level checks. Automated tests use only local
fixtures. See [Resend's guide to sending test emails](https://resend.com/docs/dashboard/emails/send-test-emails).
