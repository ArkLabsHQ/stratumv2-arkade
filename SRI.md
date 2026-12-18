# A conventional mining pool with miner-authorized Arkade payouts

**15 December 2026 · Bitcoin regtest only**

[Open the completed dashboard](sri-report.html). Select a miner to inspect their share, public key and payout transaction. Expand **Transaction records** for the coinbase, batch, payout root and miner withdrawal. The saved page works offline.

This experiment runs one central pool. It uses the official [Stratum Reference Implementation](https://github.com/stratum-mining/sv2-apps/tree/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45) (SRI) without changing its code. The pool has no payout key. Workers can reject a job whose reward differs from the split calculated from the published shares. **A dishonest pool can still hide work or give workers different share histories.** The Arkade operator and delegate are additional trust assumptions.

## Run a fresh pool

Extract the ZIP and open a terminal beside this file. Use Python 3.11+, Node 24 with npm, Go 1.27.4, Git and Docker with Compose and BuildKit. The Docker engine must run Linux amd64 containers. The lab was tested on Windows with Docker Desktop. The first run downloads sources, compiles Rust in Docker and starts a multi-container Arkade test network. Allow extra time and disk space.

```sh
python sri_demo.py
```

This opens a loopback dashboard. Wait for **Run complete**. The launcher prints the location of the saved `report.html` and the replay command, then stops the services. The live link is temporary. For a terminal-only run or to change the number of shares each rig submits, use e.g.

```sh
python sri_demo.py --no-browser --work 2 3 2
```

Each of the three arguments can be 1–32. The default is 3, 2, 1. All work, signing and redemptions are automated. No wallet, pool account, real coins or ASIC is required. Never send funds to a fixture key or point a production miner at the lab. Credentials and signing keys are for testing and publicly reproducible. The launcher publishes temporary ports on loopback. A stopped Compose project and its data, images and run directories remain on your machine for inspection.

## Audit the included run

Python, Node, npm and Go suffice. The initial dependency install and Go module download need network access. No running Bitcoin, Arkade or pool service is needed.

```sh
npm ci --ignore-scripts --no-audit --no-fund
python sri_verify.py
npm test
```

For a fresh capture use `python sri_verify.py run/offline-XXXXXXXX` with the actual directory printed by the launcher. [The verifier](sri_verify.py) derives the scripts and splits from the raw jobs and receipts. It checks the handshakes, share submissions and acknowledgments against the saved logs, reconstructs the winning block, checks the regtest header chain and transaction inclusion, verifies the batch and miner signatures, and replays all claim transitions in the Arkade VM. The dashboard is a presentation of this evidence. The checker reads the underlying records independently of the HTML. The logs are corroborating evidence, not independent signatures by SRI. A private regtest history cannot establish a public chain or prove which physical computers were online.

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

The winning job paid 1,250,000,000 sats, the regtest subsidy at height 301. The block contained no fee-paying transactions. A 2,000-sat boarding fee came out of that total. The lab charges no mining pool fee. Rig 03 found the block and received its previously established one-sixth share. The winning submission did not retroactively change the payout.

| Height | Event |
| ---: | --- |
| 301 | Core accepted [the block submitted by SRI](evidence/sri/bitcoin-block.hex). |
| 401 | First height where Bitcoin permits spending this coinbase. The lab waited for this tip, or 101 confirmations including the mining block. |
| 402 | [The Arkade commitment](evidence/sri/claims.json) spent output 0. The signed tree created one VTXO. |
| 403–407 | After claims by Rig 03, Rig 01 and Rig 02, the runner stopped arkd, its signer and wallet. Core confirmed the signed leaf plus the first two checkpoint and Ark transaction pairs. |
| 412 | Rig 01 [withdrew on Bitcoin](evidence/sri/claim-exit.json) after the five-block exit delay. The early withdrawal had failed. |

The withdrawal paid 624,998,000 sats after a 1,000-sat miner spend fee. A separate regtest wallet sponsored five fee-paying children at 15,000 sats each. Those 75,000 sats are outside the payout table. This fixture has ample liquidity and generous fee sponsorship. It does not estimate production costs.

## How workers check the job

1. **Open an epoch.** The [launcher](sri_runtime.py) gives each [reference translator](https://github.com/stratum-mining/sv2-apps/tree/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45/miner-apps/translator) a distinct identity of the form `sri/solo/<shared-bcrt1p-address>/<miner-xonly-key>`. SRI's [solo mode](https://github.com/stratum-mining/sv2-apps/blob/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45/stratum-apps/src/payout.rs#L54-L77) directs the full reward to a specified script. All miners specify the same contract. The opening job pays the roster equally if it wins before a window exists. No miner-to-miner network is needed.
2. **Count upstream accepts.** [The simulator](sri_miner.py) subscribes, authorizes, receives real jobs, hashes complete headers and submits them over SV1. A local SV1 success can [precede the pool's decision](https://github.com/stratum-mining/sv2-apps/blob/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45/miner-apps/translator/src/lib/sv1/sv1_server/downstream_message_handler.rs#L149-L159). The [adapter](sri_pool.py) waits for the correct SRI channel, identity, prefix, sequence, acceptance and rejection counters. The replay also matches the SV2 acknowledgments to pool submissions. The lab explicitly selects non-winning hashes for the opening window, then a network-valid winner for the next job. It uses a fixed local scoring target stricter than the permissive regtest channel target. This controls the experiment and would be inappropriate for real mining.
3. **Seal a previous window.** An ephemeral accounting key signs a hash chain over the ordered shares, including their worker keys, header and channel identifiers. The worker's extranonce commits to the round, key and slot. The [opening epoch and payout tag](sri_round.py) bind the tip, roster, accounting key, reward, fee, service keys, slot count and completed receipt chain. The accounting key has no spending authority. SRI itself does not issue these receipts. The adapter supplies the signing and payout policy.
4. **Verify before hashing.** Divide the net reward proportionally with largest-remainder rounding and deterministic key order. Workers rebuild the contract from [the signed window](evidence/sri/receipts.json). The address is fixed for the channel, so this demo reopens the translators for the next job. Each worker checks the parent, bits, height, transaction path, total and exact output scripts. Deleting a committed receipt, reassigning a share, replacing a signature or redirecting the coinbase causes rejection. Rig 03 then sends [the winning solution](evidence/sri/sri.json) through the translator and pool. Core's best block and coinbase must match.
5. **Board after maturity.** [ClaimBoard](ClaimBoard.ark) checks the initial contract, amount and payout root. The operator and delegate sign the Bitcoin spend. Neither needs a signature from a miner for normal boarding. The contract logic runs in Arkade. Bitcoin enforces the actual Taproot spend and [coinbase maturity](https://github.com/bitcoin/bitcoin/blob/master/src/consensus/consensus.h), with no soft fork.
6. **Redeem separately.** Each miner signs a destination-bound authorization. [Claims](Claims.ark) checks it with CHECKSIGFROMSTACK, verifies the leaf against the current unpaid root, pays the exact amount, and deletes that leaf in the successor. A relayer can refresh a proof without a new signature. The final claim empties the vault. The lab pre-signs all three tickets on one host. The miners need no simultaneous signing session. The operator refused two malformed boarding intents and [eight invalid claims](evidence/sri/redemptions.json), including reuse on the successor and a signed claim for one extra satoshi.

## Where trust remains

- **Share completeness.** The worker can identify changes to a known committed transcript. It cannot discover omitted work, fabricated alternate views, selective block withholding or pool censorship from that transcript alone. The receipt key and roster must be pinned independently. The miner key encoded in a share identifies the beneficiary and provides no client authentication. The current workers and verifier share a single host. Independent receipt storage and a common published checkpoint would help workers compare views without requiring a peer share chain.
- **Unpaid balance.** Either the operator or the delegate can stall. Together they can sign around Arkade's policy. A ticket alone gives no unilateral Bitcoin spend. The delayed rescue path requires every original miner, including those already paid. This impractical rescue was not exercised. After a successful claim the miner needs the signed transaction history, fee access and time to exit.
- **Scale and availability.** Claims serialize and each adds two ancestors. This SRI run uses **three workers**. The [128-claim experiment](CLAIMS.md) tested the claim contract with a different simulated mining layer. It did not exercise 128 live SRI connections. Persistent channel rotation, continuous accounting across blocks, variable difficulty, real transactions, reorgs, independent miner clients, renewal and bounded exit costs remain open.

## Reproducibility notes

[Dockerfile.sri](sri-lab/Dockerfile.sri) builds `pool_sv2` and `translator_sv2` with the upstream lockfile at `499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45`. [The Core image](sri-lab/Dockerfile.core) uses the checksum-pinned Bitcoin Core 31.0 IPC-capable binary. The pool receives a read-only mount for its IPC socket. [The pool log](evidence/sri/pool.log) shows a failed optional local solution archive write and disconnects during normal channel rotation. The runner saves Core's accepted block and [header history](evidence/sri/chain.json) directly.

[The isolated stack](stack.py) uses [Arkade regtest](https://github.com/ArkLabsHQ/arkade-regtest/tree/9a48e981f5f55ce1c023e7904b359b648f5835ad), arkd v0.9.27 and SDK 0.5.22. It uses an existing `ARKADE_REGTEST` checkout containing that revision, falls back to `C:/Git/arkade-regtest` when present, or clones the repository. The compiled contracts ship with the kit. The earlier [claim design](CLAIMS.md) documents the tree, ticket and exit model. Its mining round hash differs from the SRI receipt-based round described here.
