# stratumv2-arkade

What happens when a Stratum V2 pool ignores a valid share? In this Arkade regtest experiment, the miner submits the same work directly to Arkade while the SRI pool is paused. The miner receives **208,333,000 sats** and later withdraws **208,332,000 sats** with the Arkade operator offline.

The SRI pool acknowledged five shares. Arkade credited six. Each accounting transaction and its checkpoint carries one function-tweaked Arkade operator signature. **Share accounting added zero Bitcoin transactions.** Bitcoin handles the mined reward, boarding after maturity, and the independent withdrawal.

| Rig | Accepted by SRI | Credited by Arkade | Miner payout |
| --- | ---: | ---: | ---: |
| 01 · block finder | 3 | 3 | 624,999,000 sats |
| 02 | 2 | 2 | 416,666,000 sats |
| 03 · omitted share | 0 | 1 | 208,333,000 sats |

## Run the experiment

The PoC uses TypeScript, `@arkade-os/sdk`, the original Stratum V2 reference applications, and the Arkade Script VM. Python is not part of the workflow.

Requirements: Node 24+, npm, Go 1.27.4, Git, and Docker with Compose and BuildKit for Linux amd64. The first run downloads the pinned dependencies and builds the reference pool images.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run demo:direct
```

`npm run demo:direct` runs without opening a browser and saves `report.html` in the printed `run/` directory. `npm run demo` opens the live dashboard. `npm run demo:pool` runs the unmodified reference pool without a dropped share. Each command stops its containers when finished.

To replay the included capture with no running services:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
```

The [technical walkthrough](DIRECT.md) explains the test, the [fault injected into the reference pool](sri-lab/ignore-share.patch), the [ledger contract](ShareLedger.ark), and the [evidence](evidence/direct).

[![stratumv2-arkade report showing five accepted shares, six credited shares and the recovered payout](evidence/direct/dashboard.png)](stratumv2-arkade-report.html)

## How the PoC works

1. **Agree on work.** Three local rigs connect through separate SRI SV1 translators to one upstream SRI pool using the pinned [`499b92f4`](https://github.com/stratum-mining/sv2-apps/tree/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45) reference code. The pool receives a single Taproot coinbase output for the reward contract.
2. **Open the share ledger.** The runner funds a 20,000-sat Arkade VTXO holding `ShareLedger.ark`. The contract commits to 96 eligible job slots (`32` candidates per rig) through a depth-seven Merkle root.
3. **Ignore one real share.** A three-line patch in [the fault image](sri-lab/Dockerfile.ignore) makes the pool log and drop Rig 03's selected `SubmitSharesExtended` message before normal share handling. The translator and SV2 protocol are unchanged.
4. **Credit the work directly on Arkade.** The pool is paused. Rig 03's original 80-byte header is submitted to [the keyless Arkade client](src/share-ledger.ts), which invokes `ShareLedger.credit`. The Arkade operator executes the Arkade Script, processes the credit as a new ledger VTXO, and signs the resulting checkpoint. No pool signature enters the contract.
5. **Close the window.** The five shares accepted by SRI and the one recovered share form the six-credit window. The script checks the slot proof, double-SHA256 header hash, scoring target, bit-map update, and preservation of the ledger balance. The runner also sends invalid work, a changed beneficiary, a replay, a removed prior credit, and a post-closure credit; Arkade rejects each.
6. **Verify the payout before mining.** Workers reopen SRI channels against a payout contract derived from the six credited slots. Each worker reconstructs the expected contract and rejects changed jobs. SRI then submits a winning header, and Bitcoin Core accepts the block with the single shared contract output.
7. **Board and exit.** After coinbase maturity, the [SDK boarding flow](src/board.ts) turns the coinbase output into one claim VTXO. Miners sign their own destination-bound claims. The test stops `arkd`, its signer, and its wallet, then publishes the saved unroll path and confirms Rig 03's independent Bitcoin withdrawal.

## Project shape

- `src/sri-demo.ts` runs the complete reference-pool demo and local dashboard.
- `src/sri-pool.ts`, `src/sri-runtime.ts`, `src/sri-miner.ts`, and `src/sri-round.ts` drive the upstream SRI pool and translators.
- `src/share-ledger.ts` calls `@arkade-os/sdk` directly for `ShareLedger.ark` funding, direct credit, and replay.
- `src/contracts.ts` and `src/board.ts` build the Arkade contracts, proofs, batch, and claim transactions with the SDK.
- `src/pool.ts`, `src/sv2.ts`, and `src/regtest.ts` implement the local mining peers, SV2 frames, and regtest fixtures.
- `src/audit.ts`, `src/manyaudit.ts`, `src/claim-audit.ts`, and `src/replay.ts` verify captured evidence without Docker or miner keys.
- `vm/` is the Go Arkade Script verifier used for replay.
- `docs/` is the static GitHub Pages site with interactive demos and captured visuals.
- `sri-lab/` contains the two small Dockerfiles that build the upstream `pool_sv2` and `translator_sv2` binaries and the injected ignored-share patch.

## Earlier experiments

**[Conventional Stratum V2 pool](SRI.md)** uses the unmodified reference pool. Three simulated rigs score shares, Arkade boards the single spendable coinbase output after maturity, and each miner claims from one shared VTXO. Open the [recorded dashboard](sri-report.html) or run `npm run demo:pool`.

**[128 individual claims from one boarded VTXO](CLAIMS.md)** uses Arkade Script `CHECKSIGFROMSTACK` and a Merkle root of unpaid shares. Each miner authorizes its own payout independently. Run `npm run replay:claims` or `npm run claims` for a fresh regtest run.

**[100 miners from one coinbase output](HUNDRED.md)** places 100 VTXOs in one batch leaf. Two miners withdraw separately with the Arkade operator stopped. Run `npm run many`.

The [baseline pair and solo experiments](BASELINE.md) document the original two-recipient tests, including pre-signed exits and separate coinbase outputs.

## Verify locally

The repository ships two captured SRI runs: [the direct recovered-share run](evidence/direct) and [the unmodified pool run](evidence/sri), plus captures for the earlier claim, multi-miner, offline, pair, and solo flows.

```sh
npm run typecheck
npm test
npm run verify
npm run verify:sri
npm run replay
```

`npm test` contains 34 Node tests covering the SV2 wire format, job reconstruction, payout rounding, proof-of-work checks, the 100-miner window, the claim tree, the SRI receipts, and tamper rejection. `npm run replay` audits pair, solo, delegated, guarded, 100-miner, and 128-claim evidence; `npm run replay:claims` audits only the 128-claim capture.

## GitHub Pages

The static site in [`docs/index.html`](docs/index.html) contains an interactive dropped-share walkthrough, the 100-miner payout calculator, architecture visuals, and the captured dashboard image. It is deployed by [the Pages workflow](.github/workflows/pages.yml) from the `docs/` directory. Run `npm run build:pages` to regenerate `docs/data.js`, the generated evidence reports, and the copied dashboard image.

## Scope

This is a fixed-target regtest lab. It uses a 96-slot committed window, a single frozen template per round, three live SRI workers, and one host for the services. It does not implement continuous pool accounting, variable difficulty, a peer-to-peer share network, ASIC integration, or production renewal. The local replay takes the starting template and chain snapshot as inputs.

Relevant upstream implementations: [Arkade TypeScript SDK](https://github.com/arkade-os/ts-sdk), [arkd](https://github.com/arkade-os/arkd), [Arkade regtest](https://github.com/ArkLabsHQ/arkade-regtest), [SRI applications](https://github.com/stratum-mining/sv2-apps), and the [Stratum V2 mining protocol](https://github.com/stratum-mining/sv2-spec/blob/main/05-Mining-Protocol.md).
