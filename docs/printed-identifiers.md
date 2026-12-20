# Printed contract identifiers in search

PASSPort, Checkbook NYC and City Record pages print a registered contract number
in segments, for example `CT1-071-20258801626`. The keyword search index stores
the compact key `CT107120258801626`. Keyword tokenization split the printed form
into `ct1`, `071` and `20258801626`. None of those tokens matched the indexed
key, so a reader who pasted the number from a source page got no contract back.

## Contract

[`capabilities/printed_identifiers.mjs`](../capabilities/printed_identifiers.mjs) (decision recorded in [`docs/architecture.md`](architecture.md))
owns the exact identifier helpers. The search index producers and the Worker
query path both import it.

- **Probe.** `probePrintedContractIdentifier(query)` accepts a whole query of exactly
  `CT1`, a separator, 3 digits, a separator, and 11 digits. The separator is
  ASCII `-` or one of the Unicode hyphens or the en dash that can appear in pasted
  text (U+2010 to U+2013). Letters may be in either case, and whitespace around
  the number is ignored. The probe rebuilds the compact key from the three
  segments and returns `{ input, key, display, form, receipt }`. Any other input
  returns `null`:
  - partial numbers such as `CT1-071`
  - segments of the wrong length
  - other prefixes such as `CT2` or `CTA1`
  - space separators or doubled separators
  - a number inside a longer query
- **Query rewrite.** For the printed form only, `worker/src/search.mjs` searches the
  compact key in place of the query, using the same shard and request budget.
  The response `query` keeps the original text. `resolved_term.printed_identifier`
  reports the input, the key, the printed display form and the
  `printed_contract_identifier_v1` receipt. Scope parameters pass through
  unchanged. A compact query is not rewritten, and its response does not change.
  `/search`, `/suggest` and semantic candidates all go through this handler.
- **Identity evidence.** The probe does not check that a key exists. A probed
  key identifies a contract only when an admitted indexed procurement document
  carries that key. A well-formed number with no admitted document returns no
  procurement.
- **Index.** `exactIdentifierVariants` is unchanged. Planning (`C 240123 ZMK`)
  and Council (`LU 0123-2024`) display variants keep their existing formatting.
  CT1 keys stay compact in `search_text` and `identifier_values`, so the
  committed keyword search shards do not change.
- **Compatibility.** `site/search_identifier_support.mjs` re-exports the
  capability for producers that still import the old path. It contains no logic
  of its own.

## Release evidence

Input revision: `main` at `4fa35f0b6`. The committed keyword search shard
manifest has logical index `sha256:65c599de…6396`, and the procurement family
`as_of` is `2026-12-19T11:59:45Z`. These counts were measured from the committed
procurement shard:

| Measure | Count |
| --- | ---: |
| Indexed procurement documents | 20,491 |
| Documents carrying a well-formed compact CT1 key | 18,298 |
| Distinct CT1 keys (one per document) | 18,298 |
| CT1 keys whose printed form probes back to the same key | 18,298 |
| Excluded: `CTA1…` identifiers (different prefix, not probed) | 636 |

Latency was measured in `test/printed-identifiers.test.mjs`. The test sends
identical repeated queries through the real handler, backed by an in-memory D1
built from the committed read model. These are local fixture timings, not
production timings. Over 12 runs per form, the p95 was 3.9–5.8 ms for both the
compact and printed queries. Both forms issue the same number of D1 statements.
The existing performance gates and shard budgets are unchanged.

Old readers are unaffected. Compact-query responses are byte-compatible, the
added `resolved_term.printed_identifier` field appears only for a rewritten
printed query, and the old import path still works.
