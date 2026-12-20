# Turbo upgrade (fork of RattleSolana/Rattle-Launchpad)

Upstream: https://github.com/RattleSolana/Rattle-Launchpad @ `f543476636d85c141228919e450d58d1dbd45236`, Apache-2.0. All upstream credit and license retained.

## What changed
New `scripts/build-programs.sh`: builds the four on-chain programs
(v2 `programs/launchpad.rt` + `pool.rt`, v3 `programs/v3/launchpad.rt`
+ `pool.rt`) in parallel with `xargs -P` instead of one after
another. `RATTLEC=/path/to/rattlec`, `JOBS=N` and an output-dir
argument are supported.

## Measured (VM: 4 cores; rattlec release binary; median of 3)
| Workload | Serial | Parallel |
|---|---|---|
| Build all 4 programs | 2.999 s | 2.094 s (**1.43x**; the v3 launchpad dominates) |

Output identity: all four `.so` files are SHA-256-identical between
serial and parallel builds:
- launchpad `dfa343d0...`, pool `6615cc24...`
- v3 launchpad `232a98c7...`, v3 pool `e9b7098f...`

## What was NOT changed / limits
- No `.rt` program logic, app JS, or test code touched; deployed
  program bytes are unchanged.
- `tests/` (LiteSVM + Solana crates) and `app/test/*.mjs` were not
  run here: the app tests need a devnet keypair/RPC, and the Rust
  tests pull the full Solana crate tree. Run `cargo test --release`
  in `tests/` on a bigger machine / CI before merging upstream.

## Reproduce
```sh
RATTLEC=/path/to/rattlec scripts/build-programs.sh target/programs
sha256sum target/programs/*.so
```

## CI

GitHub Actions is enabled on this fork (2026-12-21). CI runs on every push to `main`.
