# Stratum V2 × Arkade

A regtest demo for pools already using Stratum V2. Keep the reference pool in charge of mining. Add Arkade to track work offchain and let each miner claim their part of one block reward.

**[Play the five-step demo](https://arklabshq.github.io/stratumv2-arkade/#demo)** · [Inspect a completed run](https://arklabshq.github.io/stratumv2-arkade/reports/pool.html) · [Read the contracts](https://arklabshq.github.io/stratumv2-arkade/#contracts)

## Run the experiment

Install **Node.js 24+ with npm, Git, tar and Docker** with Compose and BuildKit for Linux amd64. Start Docker, then run

```sh
git clone https://github.com/ArkLabsHQ/stratumv2-arkade.git
cd stratumv2-arkade
npm run demo
```

The first run installs the locked dependencies, builds the reference applications and starts a private Bitcoin regtest. The dashboard opens automatically. If you’re running headless, use `npm run demo -- --no-browser` and open the printed loopback URL while it runs.

Select any miner to inspect their split and claim. When the run finishes, the services stop and the dashboard remains available as `report.html` in the printed `run/offline-…` directory. Docker retains the stopped project and volumes. The demo supplies the rigs, test keys and regtest funds.

**Try a different split** with `npm run demo -- --work 2 3 2`. Each number sets one rig’s scoring shares, from 1 to 32. The default is `3 2 1`.

## Follow one payout

1. **Connect.** Three simulated rigs each use an unmodified `translator_sv2` to open a separate channel to one `pool_sv2`. The reference pool gets its template from Bitcoin Core over IPC.
2. **Credit shares.** The TypeScript adapter observes upstream acceptance and relays the same work to [ShareLedger.ark](ShareLedger.ark) through the [Arkade TypeScript SDK](src/share-ledger.ts). The contract checks a miner’s eligible job, header and unused slot. Six credits close the window. Funding and updating the ledger add **zero Bitcoin transactions**.
3. **Check the split.** The adapter converts credited shares into amounts and builds a single Taproot payout script. The workers reopen channels using SRI’s [solo payout address](https://github.com/stratum-mining/sv2-apps/blob/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45/stratum-apps/src/payout.rs#L54-L77). Before hashing, each [worker](src/sri-miner.ts) checks the job pays exactly that script. The pool submits the winning block.
4. **Board the reward.** A coinbase mined at height 301 can first be spent in block 401. The demo mines the maturity blocks locally. The delegate and Arkade operator sign the boarding spend. [ClaimBoard.ark](ClaimBoard.ark) checks the amount, claim contract and root of unpaid balances. The batch at height 402 creates one shared offchain output, called a VTXO.
5. **Claim.** Each miner signs an authorization for a specific amount and destination. [Claims.ark](Claims.ark) checks it with `checkSigFromStack`, pays the miner and removes that claim from the remaining balance. Miners can claim separately. One miner also demonstrates a Bitcoin withdrawal after the operator stops.

The [recorded run](evidence/pool) mined **1,250,000,000 sats** and spent **2,000 sats** on boarding. The demo charges no pool fee.

| Miner | SRI accepted | Arkade credited | Miner payout |
| --- | ---: | ---: | ---: |
| Rig 01 | 3 | 3 | 624,999,000 sats |
| Rig 02 | 2 | 2 | 416,666,000 sats |
| Rig 03 · block finder | 1 | 1 | 208,333,000 sats |
| **Total** | **6** | **6** | **1,249,998,000 sats** |

## Where it fits in a pool

The default path builds `pool_sv2` and `translator_sv2` from [sv2-apps at 499b92f4](https://github.com/stratum-mining/sv2-apps/tree/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45) with the upstream lockfile. [The runner](src/sri-runtime.ts) supplies the pool configuration and translator identities. [The adapter](src/sri-pool.ts) coordinates scoring, verifies the ledger and changes payout jobs. It uses standard SRI messages and requires no peer-to-peer share network or Bitcoin consensus change.

The [worker checks](src/sri-round.ts) connect the Arkade ledger to the Bitcoin payout. Bitcoin enforces coinbase maturity and the Taproot spend. Arkade enforces the share and claim rules. The pool holds no payout key. The delegate and operator participate in boarding and claims. The independent withdrawal starts from a miner’s **already claimed** balance.

This is one fixed-difficulty window with 96 eligible job slots, a frozen template and three simulated rigs on one host. The fixture selects non-winning shares first and a winning job after the payout check. A continuous deployment would need job and proof distribution, difficulty weighting, channel rotation, renewal and reorg handling.

## Check the records

To verify the checked-in run without mining, use

```sh
npm ci --ignore-scripts
npm run verify:pool
```

[The verifier](src/sri-verify.ts) reads the underlying jobs, SRI acknowledgements, ledger transitions, Bitcoin headers, batch and miner claims. It builds the Arkade Script verifier with local Go or Docker. Set `ARKADE_VM_BUILD=docker` to force the Docker build. To check a fresh run, pass its printed folder to `node src/sri-verify.ts`.

<details>
<summary>Recovery, other experiments and development commands</summary>

| Experiment | Fresh run | Replay |
| --- | --- | --- |
| [Direct submission while a patched pool ignores a valid share](DIRECT.md) | `npm run demo:direct` | `npm run verify` |
| [Adapter-signed receipts with the stock pool](SRI.md) | `npm run demo:pool` | `npm run verify:sri` |
| [100 miner outputs in one batch leaf](HUNDRED.md) | `npm run many` | `npm run replay` |
| [128 sequential claims from one VTXO](CLAIMS.md) | `npm run claims` | `npm run replay:claims` |

The scale runs use their own mining fixtures. The [technical lab](https://arklabshq.github.io/stratumv2-arkade/lab.html) includes a recovery walkthrough, the payout calculator and detailed reports.

Use `npm run typecheck` and `npm test` for local checks. `npm run build:pages` rebuilds the data, contract sources and reports under `docs/`. The [Pages workflow](.github/workflows/pages.yml) publishes the checked-in site.

</details>
