# Latin diacritic name recall in search

An organization can be published with or without the accents in its name.
Nuestros Niños Day Care Center appears as `NUESTROS NINOS DAY CARE CENTER,
INC.` in the retained procurement shards, so a search for `Nuestros Niños`
reached the FTS5 candidate set but failed the exact-token matcher and returned
an empty list. The four reviewed procurement aliases in
`site/data/procurement_search_aliases.json` address one shelter procurement and
cannot fix ordinary spelling differences across publishers.

## Contract

[`capabilities/name_recall.mjs`](../capabilities/name_recall.mjs) (decision
recorded in [`docs/architecture.md`](architecture.md)) owns the shared operation.
It imports nothing from `site/` or `worker/`. The old keyword-index path
`site/keyword_search_index_shards.mjs` re-exports the reusable helpers unchanged
and holds no duplicate fold logic.

- **Latin-only fold.** `foldLatinDiacritics(value)` folds composed and
  decomposed Latin diacritics to their base letters. Non-Latin scripts and
  non-diacritic characters stay untouched. The fold never rewrites a stored
  label, title, summary, alias or canonical object reference.
- **Secondary index keys.** `nameRecallSecondaryKeys(document)` derives the
  folded Latin keys for one admitted SearchDocument. `nameRecallIndexKeys(index)`
  builds the same read-only projection over a keyword search index. The stored
  shards and `search_text` are unchanged, so the committed index bytes and old
  readers stay compatible. The index is bounded to the same family shards and
  request budget as before.
- **Exact priority, folded fallback.** The query path resolves the exact query
  first. `matchNameRecallDocument` returns exact evidence unchanged when the
  exact matcher hits. Only when it misses does the same fold apply to the query
  and to the document fields. The fallback evidence is re-anchored on the
  original published field passage, keeps the original term and marks, and
  carries the `latin_diacritic_fold_v1` receipt under `match_evidence.recall`.
- **Union by identity.** `searchNameRecallFamily` and the award producer union
  exact and fallback candidates by object reference inside the existing result
  and coverage limits, with exact candidates first. A folded name never merges
  two identities: different records or colliding vendor names stay separate
  `object_ref`s. Name recall only widens search candidates; it never creates a
  facility link or equates an operator with a facility.
- **Query receipt.** An accented query keeps its original response `query` and
  reports the folded text once under `resolved_term.name_recall`. An unaccented
  query response is unchanged.
- **Request budget.** The fold runs on the candidate batch already loaded from
  D1 (or the optional R2/WASM index). It adds no D1 statement, shard read, fetch
  or round trip and preserves the existing result caps and performance gates.

## Release evidence

Input revision: `main` at `7618201e348aea11a80d8864ab26be569ed9edf5`. The
committed keyword search shard manifest has logical index
`sha256:65c599de…6396`, 12 families and 24,071 documents. These counts were
measured from that committed index:

| Measure | Count |
| --- | ---: |
| Indexed documents across all families | 24,071 |
| Indexed procurement documents | 20,491 |
| Documents carrying Latin diacritic forms | 42 |
| — people | 12 |
| — meetings | 5 |
| — procurements | 25 |
| Committed records for the unaccented operator spelling | 3 |

All result rows below are **fixtures** under `test/fixtures/name-recall/`, not
live observations or a new read-model release. The frozen eight-row operator
sample has four OCP award rows and four shared-procurement rows (eight distinct
`object_ref`s). The multi-vendor fixture adds composed and decomposed stored
labels, an unaccented colliding vendor name and a second vendor.

| Check | Result |
| --- | --- |
| Old failure (`legacy-failure.json`) | Recorded at the base revision: the accented spelling returned `[]` through the handler and matched 0 of 4 documents per producer with the exact-token matcher; the unaccented spelling reached all 8 records. The unchanged public matcher still returns 0 accented matches on the fixture documents. |
| Operator replay (A1) | `Nuestros Niños`, decomposed `Nuestros Niños` and `Nuestros Ninos` each recover the same 8 distinct records, with no duplicate reference, 4 award + 4 shared-procurement producers, and unchanged amounts for every record. |
| Multiple vendors and boundary (A2) | Composed and decomposed labels preserve their original accents; the accented and unaccented `Café Verde` / `CAFE VERDE` vendor names stay four separate identities. `東京`, `МОСКВА` and Cyrillic combining marks are unchanged. Results remain procurement records and add no `site_history` facility link. |
| Migration (A3) | `capabilities/name_recall.mjs` and the `site/keyword_search_index_shards.mjs` re-exports return the same fold, secondary-key and union results. The capability has no imports; callers import it directly and hold no copy of the fold. |
| Request budget (A4) | Accented and unaccented queries issue the same D1 statement count; one family search issues the same count in both forms. No fetch, shard load or result-limit change was added. |
| p95, identical queries | Local fixture timings over 12 runs per form, through the real handler over an in-memory D1: p95 was 11.95 ms accented and 8.97 ms unaccented on this revision. These are fixture timings, not production timings. The fold itself is a sub-millisecond string transform. |

Exclusions: the four reviewed procurement aliases are unchanged; no stored
SearchDocument, label, search shard, canonical reference or facility history was
rewritten. Non-Latin scripts are excluded from folding, and Latin characters
without decomposable diacritical marks keep their existing spelling.

Old readers are unaffected. Exact-match evidence and unaccented query responses
are unchanged; fallback matches add an additive `recall` receipt and
`matched_original_term`, accented queries add `resolved_term.name_recall`, and
the existing keyword matcher and shard formats still work through their old
paths.

Check: `node --test test/name-recall.test.mjs`.
