# Reference pool payouts with adapter-signed receipts

**Bitcoin regtest · 15 December 2026**

[Open the completed dashboard](sri-report.html). Select a miner to inspect their share, public key, and payout transaction. Expand **Transaction records** for the coinbase, batch, payout root, and miner withdrawal. The saved page works offline.

This experiment runs one pool using the official [Stratum Reference Implementation](https://github.com/stratum-mining/sv2-apps/tree/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45) (SRI) without changing its code. Three simulated rigs use separate SRI translators and SV2 channels. The pool has no payout key: workers reconstruct the expected reward contract from the share record and reject a different job before hashing.

## Run a fresh pool

Use the [demo prerequisites](README.md#run-the-experiment). This variant tracks work with signed receipts. The [default pool demo](README.md) records work on Arkade.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run demo:pool
```

The command starts a loopback dashboard, waits for the run to complete, saves `report.html`, prints the replay directory, and stops the services. For a terminal-only run or different share counts:

```sh
node src/sri-demo.ts --receipts --no-browser --work 2 3 2
```

Each of the three arguments can be `1`–`32`; the default is `3 2 1`. All work, signing, and redemptions are automated. The fixture uses public deterministic keys and disposable regtest funds.

## Audit the included run

Node, npm, and Go suffice. The initial dependency install and Go build need network access, but no running Bitcoin, Arkade, or pool service is needed.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run verify:sri
npm test
```

For a fresh capture, run `node src/sri-verify.ts run/offline-XXXXXXXX` with the directory printed by the launcher. [The verifier](src/sri-verify.ts) derives scripts and splits from raw jobs and receipts, checks handshakes, share submissions and acknowledgments against saved logs, reconstructs the winning block, checks the regtest header chain and transaction inclusion, verifies the batch and miner signatures, and replays all claim transitions in the Arkade VM. The dashboard is a presentation of this evidence; the verifier reads the underlying records independently.

## What actually ran

```text
3 simulated SV1 rigs, each with a separate local SRI translator
  -> 3 Noise-encrypted SV2 extended channels
  -> 1 stock SRI pool using Bitcoin Core IPC
  -> 1 spendable Taproot coinbase output plus a zero-value witness commitment
  -> 1 Arkade batch after coinbase maturity
  -> 1 contract VTXO with a Merkle root of outstanding balances
  -> 3 miner-authorized claims, then a confirmed independent withdrawal
```

| Simulated worker | Scoring shares | Paid to miner VTXO |
| --- | ---: | ---: |
| Rig 01 | 3 | 624,999,000 sats |
| Rig 02 | 2 | 416,666,000 sats |
| Rig 03 | 1 | 208,333,000 sats |
| Total | 6 | 1,249,998,000 sats |

The winning job paid 1,250,000,000 sats, the regtest subsidy at height 301. The block contained no fee-paying transactions. A 2,000-sat boarding fee came out of that total. The lab charges no mining pool fee. Rig 03 found the block and received its one-sixth share; the winning submission did not change the payout.

| Height | Event |
| ---: | --- |
| 301 | Core accepted [the block submitted by SRI](evidence/sri/bitcoin-block.hex). |
| 401 | First height where Bitcoin permits spending this coinbase. |
| 402 | [The Arkade commitment](evidence/sri/claims.json) spent output 0 and created one claim VTXO. |
| 403–407 | After claims by Rig 03, Rig 01, and Rig 02, the runner stopped `arkd`, its signer, and its wallet. Core confirmed the signed leaf plus the first two checkpoint and Arkade transaction pairs. |
| 412 | Rig 01 [withdrew on Bitcoin](evidence/sri/claim-exit.json) after the five-block exit delay. |

The withdrawal paid 624,998,000 sats after a 1,000-sat miner spend fee. A separate regtest wallet sponsored five fee-paying children at 15,000 sats each.

## How workers check the job

1. **Open an epoch.** [The runtime](src/sri-runtime.ts) gives each [reference translator](https://github.com/stratum-mining/sv2-apps/tree/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45/miner-apps/translator) a distinct identity of the form `sri/solo/<shared-bcrt1p-address>/<miner-xonly-key>`. SRI's [solo mode](https://github.com/stratum-mining/sv2-apps/blob/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45/stratum-apps/src/payout.rs#L54-L77) directs the full reward to the shared contract. The opening job pays the roster equally if it wins before a window exists.
2. **Count upstream accepts.** [The SV1 miner](src/sri-miner.ts) subscribes, authorizes, receives real jobs, hashes complete headers, and submits them over SV1. The [round driver](src/sri-pool.ts) waits for the correct SRI channel, identity, prefix, sequence, acceptance, and rejection counters. Replay also matches the SV2 acknowledgments to pool submissions. The lab selects non-winning hashes for the opening window and a network-valid winner for the next job.
3. **Seal a previous window.** An ephemeral accounting key signs a hash chain over ordered shares, including worker keys, headers, and channel identifiers. The worker extranonce commits to the round, key, and slot. The [opening epoch and payout tag](src/sri-round.ts) bind the tip, roster, accounting key, reward, fee, service keys, slot count, and completed receipt chain. The accounting key has no spending authority.
4. **Verify before hashing.** Divide the net reward proportionally with largest-remainder rounding and deterministic key order. Workers rebuild the contract from [the signed window](evidence/sri/receipts.json), checking the parent, bits, height, transaction path, total, and exact output scripts. Deleting a receipt, reassigning a share, replacing a signature, or redirecting the coinbase causes rejection. Rig 03 then sends [the winning solution](evidence/sri/claims.json) through the translator and pool.
5. **Board after maturity.** [ClaimBoard.ark](ClaimBoard.ark) checks the initial contract, amount, and payout root. The operator and delegate sign the Bitcoin spend. Neither needs a miner signature for normal boarding. Bitcoin enforces the actual Taproot spend and coinbase maturity without a soft fork.
6. **Redeem separately.** Each miner signs a destination-bound authorization. [Claims.ark](Claims.ark) checks it with `CHECKSIGFROMSTACK`, verifies the leaf against the current unpaid root, pays the exact amount, and deletes that leaf in the successor. A relayer can update a proof without a new miner signature. The final claim empties the vault. The lab signs all three tickets on one host, and Arkade rejected two malformed boarding intents and [eight invalid claims](evidence/sri/redemptions.json), including replay on the successor and a signed claim for one extra satoshi.

## Scope

- The receipt chain is an adapter policy. SRI itself does not issue these receipts; the test pins the roster and receipt key for replay.
- The three workers, verifier, and services run on one host. The worker key inside a share identifies its beneficiary and does not provide client authentication.
- Claims serialize and each adds two ancestors. This SRI run uses three workers; the [128-claim experiment](CLAIMS.md) tested the claim contract with a separate simulated mining layer.
- Persistent channel rotation, continuous accounting across blocks, variable difficulty, real transactions, reorgs, independent miner clients, renewal, and bounded exit costs remain outside this fixture.

## Reproducibility notes

[Dockerfile.sri](sri-lab/Dockerfile.sri) builds `pool_sv2` and `translator_sv2` with the upstream lockfile at `499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45`. [The Core image](sri-lab/Dockerfile.core) uses the checksum-pinned Bitcoin Core 31.0 IPC-capable binary. The pool receives a read-only mount for its IPC socket. [The pool log](evidence/sri/pool.log) shows a failed optional local solution archive write and disconnects during normal channel rotation. The runner saves Core's accepted block and [header history](evidence/sri/chain.json) directly.

[The isolated stack](src/stack.ts) uses [Arkade regtest](https://github.com/ArkLabsHQ/arkade-regtest/tree/9a48e981f5f55ce1c023e7904b359b648f5835ad), `arkd` v0.9.27, and Arkade SDK 0.5.22. It uses an existing `ARKADE_REGTEST` checkout containing that revision, falls back to `C:/Git/arkade-regtest` when present, or clones the repository. The compiled contracts ship with the kit. The earlier [claim design](CLAIMS.md) documents the tree, ticket, and exit model.
