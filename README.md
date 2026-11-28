# PNG Squeeze — 28 November 2026

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/tiannuryadins/png-squeeze-20261128/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/tiannuryadins/png-squeeze-20261128/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127):
squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.

`main.ts` (Node 22, built-ins only, no network at runtime) decodes each
screenshot, tries palette / grey / grey+alpha / RGB / RGBA reductions with
fixed Paeth, Sub, Up and per-row entropy-adaptive filtering, deflates each
candidate with zlib level 9 and keeps the smallest valid PNG. Deterministic:
two runs write identical bytes.

Practice set: 662,923 / 1,000,000 (house baseline fixed-paeth: 420,399).
