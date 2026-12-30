# Machine-client profiles for the tool endpoint

`POST /mcp` accepts four kinds of caller. This page is the operator contract for the named
profile, and says how to test the endpoint without using up a public caller's limit.

| Caller | Credential | Inventory | Quota key |
| --- | --- | --- | --- |
| Anonymous | none | full | connecting address |
| Endpoint-wide bearer | `MCP_BEARER_TOKEN` | full | connecting address |
| Named profile | a profile secret binding | the profile's allowlist | the profile id |
| Internal testing | a token signed with `MCP_DEVELOPER_KEY` | full | the developer bucket for that address |

Adding a profile does not alter the first two. Unmatched bearers follow
the fail-closed rule under [Rotation](#rotation).

`capabilities/machine_client_profile.mjs` owns the declarations, the resolution rules, and the
validation. `test/machine_client_profile.test.mjs` is the contract test.

## What a profile is

A profile is a named integration identity with three parts:

- a **stable id** (`public-research-read`), used as the quota meter key and the telemetry label;
- an **exact allowlist** of registered public-read capability tools, plus any contract-surface
  read (a tool that answers from the endpoint's published contract rather than from a record);
- one or more **deployment-secret binding names** whose values authenticate the profile.

The allowlist is written out as a literal list rather than derived from the capability registry
at runtime. A grant that recomputes itself silently widens on the day a new public read is
registered; the literal list means adding a capability to a profile is a deliberate edit.
`validateMachineClientProfiles()` then re-derives every claim against the registry, so the
literal and the registry cannot drift apart unnoticed in either direction.

## Why discovery is filtered, not just calls

A tool an integration can see is a tool it will eventually try. Filtering `tools/list` by the
authenticated profile is what keeps the grant honest about its own shape; rejecting only at call
time would advertise authority the integration does not have.

For the same reason an ungranted call is refused with the ordinary unknown-tool error rather than
a distinct "not granted" message. A distinguishable refusal is a discovery oracle: it would let a
caller enumerate the withheld inventory one name at a time, which is exactly the leak the
filtered listing exists to close. The distinction is preserved internally in telemetry's
`error_class`, which is not returned to the caller.

## What a profile may never carry

Profiles grant registered public-read capabilities and contract-surface reads. The negative rule
excludes watch preview, watch creation, future mutations, administrative routes, raw source or
store access, subscription authority, and email authority.

This is enforced against the capability registry, not merely documented. A capability tool joins
a profile only if the registry says it has `operationClass: read`, `authorityClass: public_read`,
`storeAccess: provider-only`, and a registered capability reference.

The one other thing a profile may hold is a **contract-surface read**: a read that answers from
this repository's own published contract, holds no capability reference and reaches no store at
all. `list_capability_gaps` is one — it returns the capability gaps the endpoint declares about
itself, which an anonymous caller can already read, so a profile carrying it gains no record
access. A profile that could not see it would be told what the endpoint answers and never what it
declares it cannot. That class is derived from the tool bindings, so a tool cannot join it by
being renamed or listed: the moment a binding holds a capability or any store access it stops
qualifying, and the profile fails validation. Authenticating as a profile grants no database,
key-value, object-store, subscription, or email authority.

## Quota

An authenticated profile meters on its own stable id under the `mcpclient` meter; anonymous
callers keep the `mcpip` per-address meter. The two namespaces are separate, so a profile and an
anonymous caller sharing one address do not share a bucket.

This is the point of the profile identity: a gateway that collapses many users onto one address
used to exhaust a single shared address bucket, making those users each other's noisy
neighbours. Metering by integration instead moves the ceiling to the party that actually holds
the grant.

Actor identifiers are hashed before they become KV keys (`worker/src/lib/meter.mjs`), so neither
a profile id nor an address appears directly in a key name.

## Internal testing

Our own tests must not spend the anonymous limit. In order of preference:

1. **The local server.** It runs the real handler over this checkout's data, sends nothing to
   Cloudflare, and has no daily limit. At the start it lists the tools it can answer.
   `--data-plane-dir <dir>` adds bid openings, contracts by end date, vendor payments, capital
   projects and the cases behind a lead from a copy of their published files, such as
   `<dir>/data/bid-ledger/index.json` or `<dir>/data/leads/index.json`. The list of leads and one
   lead answer from the checkout without it.

   ```
   make prepare-offline
   node tools/serve_local_mcp.mjs
   ```

   `make prepare-offline` writes generated files, so use a disposable checkout.

2. **The live endpoint with a developer token**, only when the question is about the deployed
   system.

   ```
   node tools/mcp_developer_call.mjs --tool browse_rules --args '{"limit":1}'
   ```

   The tool reads the signing key from `MCP_DEVELOPER_KEY`, or from the file named by
   `CITYSCROLL_MCP_DEVELOPER_KEY_FILE`, which must have mode 0600. It makes a token that lasts five minutes
   and never prints the key or the token. `--dry-run` shows the request without sending it.
   It ends with "Counted in the developer bucket." when the endpoint accepted the token. If the
   endpoint did not, the tool says the request was counted in the public bucket and exits 1.

3. **Never the anonymous bucket.**

A valid token in `X-CityScroll-MCP-Developer` meters the request under `mcpdev`, in the developer
bucket for that address: 20,000 a day, or `MCP_DEVELOPER_MAX_PER_DAY` when that is set. Over the
limit it gets the same `429` as anyone else. Tools, answers and the plain-English limit are those
of an anonymous caller, and the request is recorded as developer use, not public use. A missing,
expired or invalid token is ignored, and the request counts in the public bucket for its address.
A named profile keeps its own meter even with a token.

The answer to a request with a valid token carries `X-CityScroll-MCP-Meter`, naming the meter that
counted it (`mcpdev` for the developer bucket). No other answer carries that header, so a wrong or
rotated key shows as a missing header, not as a quiet draw on the public limit.

`MCP_DEVELOPER_KEY` grants this bucket and nothing else. `ANALYTICS_DEV_KEY` does not grant it: that
key's token only marks a request as developer use. Set the key, at least 32 characters, with
`wrangler secret put MCP_DEVELOPER_KEY`; to rotate it, put a new value and replace the local copies.
Tokens signed with the old value stop working at once. While the binding is unset, the path is off.

## Credentials

Profiles name secret **bindings**; they never contain secret values. Set a value with:

```
wrangler secret put MCP_CLIENT_PUBLIC_RESEARCH_TOKEN
```

Nothing in this repository holds the value: not the profile declaration, not the telemetry
record, not the receipt projection (`describeMachineClientProfile()`), and not the generated
integration client under `integrations/generated-client/`, which is handed to third parties and
must not even name the binding. A compromised generated component therefore cannot recover the
credential held by the gateway that calls the endpoint.

Presented credentials are compared by digest, so a timing observer learns nothing about a
secret's length or matching prefix.

### Rotation

Each profile accepts a current and a previous binding:

```
MCP_CLIENT_PUBLIC_RESEARCH_TOKEN            # current
MCP_CLIENT_PUBLIC_RESEARCH_TOKEN_PREVIOUS   # accepted during a rotation window
```

To rotate: put the new value in the current binding, move the old value to the previous binding,
let live integrations move over, then unset the previous binding. An unset binding never
matches, so unsetting is the revocation.

Rotation and revocation change **which credential authenticates**. They never change the profile
id, its allowlist, or its meter key, so capability semantics survive a rotation untouched.

A nonempty bearer that matches neither a profile secret nor the endpoint-wide bearer fails
closed with `401`, even when no profile secrets remain configured. It does not fall back to
anonymous access — otherwise revoking the last profile token would quietly downgrade an
integration to the unfiltered anonymous inventory instead of locking it out. Empty and malformed
bearer headers retain their existing handling: they present no credential, so they are anonymous
unless `MCP_BEARER_TOKEN` requires authentication.

## Telemetry

Profile telemetry is emitted only when the deployment provides a
`MACHINE_CLIENT_TELEMETRY.write` sink. One record carries exactly six fields:

`profile_id`, `capability_reference`, `availability`, `duration_ms`, `count`, `error_class`.

The key set is closed by the builder. There is no field for request arguments, response bodies,
prompt text, resident query strings, entity names, addresses, or credentials, and unknown inputs
are dropped rather than passed through — a caller cannot widen a record by handing it more.
`error_class` is a small closed enumeration, so an exception message can never arrive as free
text. Telemetry failures are swallowed: measurement must never break the call being measured.

Deployed MCP usage collection is separate from that optional six-field sink. The Worker writes
versioned, content-free protocol observations to the existing `USAGE_ANALYTICS` binding and folds
them into authenticated private statistics. See [`docs/mcp-usage-observation.md`](mcp-usage-observation.md).
