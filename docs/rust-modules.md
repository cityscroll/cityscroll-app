# Rust/WebAssembly modules: reproducible build recipe

The Worker loads two WebAssembly modules compiled from Rust:

| Crate | Committed binary |
| --- | --- |
| `rust/cityscroll-search-index-wasm` | `worker/src/lib/search_index_wasm.wasm` |
| `worker/rust/keyword-matcher-wasm` | `worker/src/lib/keyword_matcher_wasm.wasm` |

Each committed binary must be rebuildable byte for byte from its source. The
recipe pins the compiler in `rust-toolchain.toml` (one exact stable release
plus the `wasm32-unknown-unknown` target), locks dependency versions in each
crate's committed `Cargo.lock`, and remaps local paths so the output does not
depend on the checkout location or home directory.

## Rebuild

```sh
npm run build:rust     # node tools/rust_modules.mjs build
```

`build` compiles both crates with `--locked`, copies each binary to its
committed location, and rewrites `rust/modules.json` with the crate path,
binary path, sha256, byte size, and toolchain version for each module.
Intermediate build output lands in `rust/target/`, which is git-ignored by
`rust/.gitignore`. Commit the rebuilt binaries and the manifest together.

## Verify

```sh
npm run verify:rust    # node tools/rust_modules.mjs check
```

`check` rebuilds both crates into a temporary directory and fails, naming the
module, when a committed binary differs from the locked rebuild, when the
manifest disagrees with a committed binary, or when the manifest toolchain is
not the pinned one. It writes nothing into the repository. CI runs it whenever
the Rust sources, lock files, committed binaries, manifest, toolchain pin, or
this tool change.

## Unit tests

```sh
node tools/rust_modules.mjs test
```

`test` runs `cargo test --locked` for each crate on the host target, through
the compiler pinned in `rust-toolchain.toml`. It does not cross-compile to
WebAssembly and it does not rewrite the committed binaries. The cases cover
ordinary matches, empty input, malformed input, Unicode normalization, and
ordering tie-breaks. Expected values come from the documented JavaScript
keyword matcher (`site/keyword_matcher.mjs`), the documented BM25 / CSIX
ordering, and JSON fixtures under `test/fixtures`. CI runs this in the Rust
WebAssembly modules job before the byte-for-byte rebuild check.

## Real-data replay

```sh
npm run replay:rust    # node tools/pinned_replay.mjs [--limit N]
```

The replay freezes the published contracts and awards release named in
`ops/first-class-refresh/contracts-awards-release-pin.json` by content hash. It
reads each object by its sha256 from the shared offline pin cache with the same
verifier as `tools/hydrate_contracts_awards_release.mjs`, and stages its replay
inputs under `~/.cache/cityscroll/pinned-replay` outside the repository. Run
`make seed-pins` once with network access to fill the cache, or set
`CITYSCROLL_PIN_MODE=live` to fetch; it then runs both committed binaries
against their JavaScript references over the real solicitation and contract
text, offline:

- `keyword_matcher_wasm` is compared with `site/keyword_matcher.mjs` on every
  match and every match explanation over the fixed real-query list in
  `test/pinned-replay/queries.json`. Zero differences is the pass condition;
  the Rust side is what moves when they diverge.
- `search_index_wasm` builds the compact index from the same documents the way
  `tools/publish_r2_search_index.mjs` does and answers the same queries beside
  the reference keyword search. The module ranks differently by design, so the
  replay reports per-query result counts and overlap at 10 and 100 and fails
  only on a crash, a result that is not in the input, or output that changes
  between two runs on the same input.

The JSON receipt (printed and written to `.artifacts/pinned-replay/receipt.json`)
records each input with its sha256 and size, the repository revision, each
module's binary sha256, items compared per module, differences with examples,
run time per side, the verdict per module, and what the replay does not
establish (behaviour inside the Workers runtime; cost under real traffic). The
command exits non-zero on a failed verdict. `--limit N` caps documents per
family for a quick run; the default is the whole release. The frozen inputs are
committed as `test/pinned-replay/input-pin.json` and refreshed with
`node tools/pinned_replay.mjs --write-input-pin` when the release pin moves. CI
runs the replay when the Rust sources or binaries, the JavaScript references,
the release pin, or the replay tool change — not on every pull request.

## What the check proves

Given the same `rust-toolchain.toml` channel and the same `Cargo.lock`, a
fresh rebuild on an aarch64 host (macOS arm64 or Linux arm64) produces exactly
the committed bytes. An x86_64 rustc of that same release emits different
WebAssembly, so `build` and `check` refuse any other host, and CI runs the
check on `ubuntu-24.04-arm`. A reviewer can confirm that
`worker/src/lib/*.wasm` really came from the Rust sources beside it, with no
hidden build inputs: the compiler version, the compiler host architecture,
every dependency version, and every path that could leak into the binary are
all pinned or remapped.

## Updating the toolchain or dependencies

Bump `channel` in `rust-toolchain.toml` (or edit a `Cargo.toml` and refresh
its `Cargo.lock` with `cargo generate-lockfile` via rustup), then run
`npm run build:rust` and commit every changed binary plus `rust/modules.json`.
`npm run verify:rust` must pass before and after.
