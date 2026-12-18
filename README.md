# StratArkade V2

What happens if a Stratum V2 pool drops a valid share? In this regtest experiment, the miner submitted the same work to Arkade while the pool was paused. The miner received **208,333,000 sats** and later withdrew **208,332,000 sats** with the Arkade operator offline.

The pool acknowledged five shares. Arkade credited six. Each accounting transaction and its checkpoint needed only the Arkade operator's signature. **Share accounting added zero Bitcoin transactions.** Bitcoin still handled the mined reward, boarding after maturity and the independent withdrawal.

| Rig | Accepted by SRI | Credited by Arkade | Miner payout |
| --- | ---: | ---: | ---: |
| 01 · block finder | 3 | 3 | 624,999,000 sats |
| 02 | 2 | 2 | 416,666,000 sats |
| 03 · omitted share | 0 | 1 | 208,333,000 sats |

## Run the experiment

Use Docker with Compose and BuildKit for Linux amd64, Python 3.11+, Node 24, npm, Go 1.27.4 and Git. Run from this directory. The first launch downloads and builds the pinned dependencies. Use disposable regtest funds only. All wallet keys and service credentials here are public test fixtures.

```sh
python sri_demo.py --drop-share
```

The dashboard opens automatically. Choose **Dropped share evidence** to compare the share hash, accounting transaction and miner claim. The runner saves a standalone HTML report, prints its location and stops the services. Use `--no-browser` for terminal use. The [technical walkthrough](DIRECT.md) explains the test, the [fault injected into the reference pool](sri-lab/ignore-share.patch), the [contract](ShareLedger.ark) and the [evidence](evidence/direct).

To replay the included capture with no running services, run

```sh
npm ci --ignore-scripts --no-audit --no-fund
python sri_verify.py evidence/direct
```

[![StratArkade V2 report showing five accepted shares, six credited shares and the recovered payout](evidence/direct/dashboard.png)](stratarkade-report.html)

**Trust boundary.** The miner can bypass the pool for an eligible job while the accounting window is open. The Arkade operator must accept and consistently order the updates. Workers check the resulting payout before mining the next job. The operator and delegate can collude on the unpaid reward, and the pool can stop offering jobs. There is no P2P share chain.

## Earlier experiments

**[Run a conventional Stratum V2 pool](SRI.md)** with `python sri_demo.py` or open the [recorded dashboard](sri-report.html). Three simulated rigs use the official SRI translator and pool over real network connections. Bitcoin Core accepts the block, Arkade boards its single spendable output after maturity, and each miner claims from one shared VTXO. No peer share chain is involved. The pool still controls which work enters the record, and the operator and delegate can collude. Use only disposable regtest funds.

Run `npm ci --ignore-scripts --no-audit --no-fund` and `python sri_verify.py` to audit the captured run without Docker. The earlier experiments below use different mining fixtures.

**[128 individual claims from one boarded VTXO](CLAIMS.md)** uses Arkade Script CHECKSIGFROMSTACK and a Merkle root of unpaid shares. Each miner can authorize its own payout independently. The operator and a delegate sign each transition. The final claimant's long exit path is the main scaling cost. Run `python replay.py evidence/claims` after installing the dependencies below.

The [earlier 100-miner experiment](HUNDRED.md) placed 100 VTXOs in a single batch leaf with zero miner signatures. Two miners withdrew separately with the operator stopped. The sections below document the original two-recipient test for comparison.

## Two-recipient baseline

**Regtest research • 14 December 2026 • Bitcoin Core 31.0, arkd v0.9.27, SDK 0.5.22**

A winning miner can put the whole reward in **one spendable Taproot output**. An executor can board that output into an Arkade batch after coinbase maturity. Neither recipient has to sign a job, an intent, the batch or the VTXO tree. Bitcoin needs no rule change. Here the block also has a zero-value SegWit witness commitment.

**The pool has no payout key.** Miners independently derive the amounts before hashing. The strongest tested version requires a separate delegate alongside the Arkade operator. That pair can collude, and either can refuse boarding. A miner has an independent exit after the confirmed batch and receipt of the signed tree. Before then a miner alone cannot force the split.

## What was confirmed

```text
H = 408     Bitcoin coinbase
            #0    1,250,000,000 sats  Guarded P2TR
            #1                0 sats  witness commitment
                         |
            mature coinbase + operator wallet inputs
                         |
            confirmed Arkade batch · operator + delegate sign #0
                         |
            signed virtual transaction · saved before final authorization
                /                                   \
       A  937,498,500 sats                   B  312,499,500 sats
                |                                   |
            operator, signer and wallet stopped
            broadcast saved transaction + fee-paying child
            wait for relative lock on each output
                |                                   |
       A  937,497,500 sats                   B  312,498,500 sats
       own signature                         own signature
```

The VTXOs split the reward 3:1 after a 2,000-sat boarding fee. Both examples had zero transaction fees in the winning block. A separate regtest wallet paid 5,000 sats for the unroll package. Each final spend paid 1,000 sats. A real deployment needs an available fee source, a fee policy and expiry monitoring. Values and delays here are fixture choices.

| Captured run | Coinbase height | Signatures spending the coinbase in the batch | Verified result |
|---|---:|---|---|
| [Delegated](evidence/delegated.json) | 305 | Tweaked operator | Two VTXOs returned by a spendable-only indexer query |
| [Guarded](evidence/guarded.json) | 408 | Independent delegate and tweaked operator | Two VTXOs returned by the same query |
| [Guarded recovery](evidence/guarded-recovery.json) | After batch confirmation | Neither service signs the withdrawals | Bitcoin Core confirmed both individual withdrawals |

In each profile the running arkd rejected a one-sat transfer between payees that preserved the total. It also rejected substitution of the first recipient. In Guarded the test delegate deliberately signed the invalid registration proofs to exercise Arkade Script. The recorded failures are `OP_NUMEQUALVERIFY` and `OP_EQUALVERIFY`. Bitcoin Core rejected both early individual withdrawals with `non-BIP68-final` and accepted them at the five-block relative delay.

## How the split is fixed

1. **Rebuild the work history.** [The mining peer](pool.py) verifies fixed-target header shares, parent links, the coinbase and the local Bitcoin template. It uses the last three shares plus the prospective finder, integer proportional allocation and deterministic remainder tie-breaking. The demo schedules A, A, B, A repeatedly. No pool API supplies balances. A miner with a different best share tip will refuse the job. A peer can still miss a withheld share.
2. **Check the exact job before hashing.** The miner commits the parent and credited key into the coinbase and derives both destination scripts, amounts, the operator key tweak and the permitted Taproot leaves. A changed delegate changes the resulting shared output. The miner reconstructs the [SV2 messages](sv2.py) and rejects differing bytes. Extranonce rolling works because there is no pre-signed transaction spending a candidate coinbase.
3. **Board a real UTXO.** At tip H+100 the driver checks maturity, amount, script and unspent status. [Guarded.ark](Guarded.ark) checks a version-2 Arkade registration proof with message input 0, the funding UTXO at 1, no on-chain destinations, two exact VTXO amounts and witness programs, and one zero-value non-witness extension output. The SDK supplies the Arkade packet. The script checks the extension's value and script version. The operator validates this intent. The proof alone pays nobody.
4. **Verify the batch before signing.** [The executor](board.mjs) uses a fresh tree signing session. In Guarded it also holds the independent delegate key. It uses the SDK batch handler, verifies the tree signature against the actual commitment output, checks both virtual payouts and flushes the signed tree to disk before calling finalization. Bitcoin Core confirms the batch spending the actual winning outpoint. The indexer then reports both VTXOs. A production delegate should independently follow the share chain, verify operator terms and replicate recovery data to recipients or watchtowers.
5. **Leave without the operator.** [The driver](offline.py) stops arkd, its signer and its wallet and checks their Docker states. It submits the saved transaction with a child paying fees via the P2A output. Only now are the two fixture miner signing keys loaded. Each owner spends a separate output after five blocks without the other owner's signature.

### Where trust remains

| Stage | What enforces the rule | Remaining dependency |
|---|---|---|
| Job selection | Mining peers reconstruct and verify each template and share | Share availability, fork choice and independent publication. A centralized job source can censor work |
| [Delegated](Delegated.ark) before boarding | Bitcoin checks one tweaked operator signature | The operator knows the underlying key. A dishonest operator could sign another spend directly |
| [Guarded](Guarded.ark) before boarding | Bitcoin checks both the delegate and tweaked operator signatures | Either one can block progress. Together they can redirect the funds. One correctly verifying signer can veto diversion |
| Boarding never completes | A second leaf lets A **and** B jointly recover at H+180 | Both owners must cooperate. The timelock does not disable the boarding branch. There is no pre-signed rescue here |
| Confirmed boarding | Signed tree and miner-owned VTXO exit leaves | Obtain the signed branch, retain it and act within the Ark expiry window. An offline recipient depends on data availability and timely monitoring |

Bitcoin checks Taproot signatures and relative locks. **It does not evaluate Arkade Script or the share ledger.** A program tweak binds the expected program to the public key. It cannot stop the key holder from computing the tweaked secret. Delegating the tree signature also introduces a signing and data-availability assumption. The test runs separate keys on one machine. Real independence requires separate control. Giving the pool both roles defeats the design.

The useful trade is one reward output and offline distribution with a delayed joint fallback. For unilateral recovery even if the batch never exists, see the [earlier Pair and Solo experiments](BASELINE.md). Pair requires a complete pre-signed exit before mining and constrains extranonce rolling. Solo costs a separate coinbase output per recipient.

## Reproduce

Use Python 3.11+, Node 24, npm and Go 1.27.4 for the earlier VM fixtures. The compiled contracts are included. Run from this directory.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
python replay.py
```

[Replay](replay.py) rebuilds the shares, headers and coinbases. [The public audit](audit.mjs) checks the real Bitcoin funding transactions, boarding signatures, signed tree and both miner signatures. It requires no running service or signing key. Replay takes the initial template and reported chain state as inputs. It cannot establish historical confirmations, peer visibility, operator uptime or actual organizational independence.

To repeat live boarding and recovery, use Git and running Docker with Compose. The fixture uses synthetic keys and disposable regtest funds only.

```sh
python offline.py
```

[Stack setup](stack.py) archives [a pinned arkade-regtest revision](https://github.com/ArkLabsHQ/arkade-regtest/tree/9a48e981f5f55ce1c023e7904b359b648f5835ad) into a unique directory under `run/`, assigns loopback ports, starts the base and Ark services and stops the project on completion. Set `ARKADE_REGTEST` to an existing checkout containing that commit, or the helper can clone it. Run `python replay.py run/offline-XXXXXXXX` with the printed evidence directory to audit a new capture. The stopped project and evidence stay local.

The fixture advances to height 300 because the initial 25 BTC regtest subsidy exceeded the operator's 21 BTC available liquidity. [arkd checks available balance](https://github.com/arkade-os/arkd/blob/v0.9.27/internal/core/application/service.go#L3778-L3788). After the halving the full 12.5 BTC reward fit. The boarding deadline must also allow for [coinbase maturity](https://github.com/bitcoin/bitcoin/blob/master/src/consensus/consensus.h), the operator's safety margin and confirmation delays.

## Scope of the two-recipient experiment

The original Delegated and Guarded profiles use a fixed target. During one-payee startup the job uses the original Solo leaf. The driver submits warm-up blocks and boards only the selected two-payee winner per profile. These two profiles refuse a third distinct payee. The Many profile supports one through 100. SV2 extended jobs, previous hashes and share submissions are binary frames passed in memory. There is no listening pool server, Noise session, ASIC integration, peer network or production chain reorganization handling.

Next, split the delegate and operator onto independently controlled machines. Require the delegate to derive the payout vector from its own share history and distribute durable recovery packages before releasing its signature. Test service loss before boarding, a miner absent past expiry and a large multi-level payout tree. A bigger tree alone cannot resolve the pre-boarding signer assumption.

Relevant implementations include the [SDK boarding test](https://github.com/arkade-os/ts-sdk/blob/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/sdk/test/e2e/arkade-board.test.ts#L71-L150), [SDK batch handler](https://github.com/arkade-os/ts-sdk/blob/1d70dc8be39f08f7efc4feb54801cf2dffd5c106/packages/sdk/src/arkade/batch.ts), [arkd signing path](https://github.com/arkade-os/arkd/blob/v0.9.27/internal/core/application/arkade_script.go#L101-L124) and [SV2 mining protocol](https://github.com/stratum-mining/sv2-spec/blob/main/05-Mining-Protocol.md).
