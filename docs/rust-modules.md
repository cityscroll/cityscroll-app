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
