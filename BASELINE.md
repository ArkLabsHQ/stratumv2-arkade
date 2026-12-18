# Baseline experiments with miner-signed recovery

**Research result • Bitcoin Core regtest • 14 December 2026**

These two earlier experiments ask for independent recovery **even if boarding never happens**. Pair uses a pre-signed exit and Solo uses separate outputs. For the shared coinbase with offline payees, live boarding and independent exits after boarding, see the [current experiment](README.md). The statements below apply only to Pair and Solo.

The pool can relay data. It has no spending key, fee output, share database or authority to choose a payout in this prototype. The price is that each miner must validate the job, learn the share history and have a way to publish a winning block. A central gateway that alone knows the shares can still censor them.

## The decisive experiment

I replaced a miner payout script with the operator's key, keeping the value and rebuilding the Merkle root. Bitcoin Core accepted the altered block as a [proposal without a PoW check](https://github.com/bitcoin/bitcoin/blob/master/src/rpc/mining.cpp). The miner refused the same bytes **before mining**. A separate test produced a header meeting the regtest network target for a diverted job. The share verifier still gave it zero credit.

That identifies where each guarantee comes from.

| Decision | Who enforces it | What remains possible |
|---|---|---|
| Which work earns shares | Each miner validates a chain of Bitcoin headers at the share target | Forks, hidden shares, withheld blocks and unequal network visibility |
| Which payees and amounts enter a job | Each miner derives the full coinbase from the chain and a local block template | A miner can expend its own work outside this protocol |
| Whether a funded output can be redirected | Bitcoin checks every required signature, including each affected miner's | All owners can jointly authorize a different spend. A careless signer can give up its own protection |
| Whether an Arkade intent matches the agreed split | Arkade Script checks destinations, versions, amounts and proof shape. The miners sign the proof | An operator can decline service. The operator cannot spend alone |
| Whether the miner can get BTC without Arkade | A previously signed payout transaction, or the miner's own CSV leaf | Maturity, reorgs, data loss, fees and confirmation delays still apply |

### Measured payouts

The scheduled miners submitted A, A, B, A. Each share had the same target. Core actually included a transaction paying 12,345 sats of fees in each final block. The two examples straddle the regtest subsidy halving at height 150. All amounts below are test sats.

| Captured run | Height | Subsidy + fees | Bitcoin exit fee | A received | B received |
|---|---:|---:|---:|---:|---:|
| [One shared contract](evidence/pair.json) | 107 | 5,000,012,345 | 2,000 | 3,750,007,759 | 1,250,002,586 |
| [Two independent contracts](evidence/solo.json) | 230 | 2,500,012,345 | 4,000 | 1,875,006,259 | 625,002,086 |

Core mined the exits. The harness read back each confirmed output's script and value. The shared coinbase is `0821bc906ea9b4680c216cd02e75a53d4311be585aa36d92d231a568ad34d2e5:0`. Its signed payout transaction is `49b2be4ed0e349e9eb0b7b390bd398f4ff67c9a9c0e526814151af5db13bc0e3`. These IDs belong to a disposable local chain.

**Arkade evidence stops at registration proof verification.** The SDK built and signed the actual intent PSBTs. Go checked the Taproot commitments, ran the Arkade VM and verified the miners' signatures while exempting the tweaked operator key. The test did not submit to arkd, cosign a batch, issue VTXOs or exercise an Arkade unilateral unroll. The confirmed payouts above used the Bitcoin exits.

## Run or inspect

Use Python 3.11+, recent Node 22+ with npm, Go with the 1.27.4 toolchain available, and Docker for fresh mining. Tested with Python 3.14.6, Node 24.22.1, SDK 0.5.22, the dependencies in [go.mod](vm/go.mod) and Bitcoin Core 32.1. All keys are public deterministic fixtures. **Never send money to them.**

```sh
npm ci --ignore-scripts
npm test
python replay.py
python regtest.py
```

- [replay.py](replay.py) needs no private keys, running node or Docker. It reconstructs the recorded branch, validates transaction IDs, witness commitments, jobs, PoW, outputs and exit signatures, and reruns the intent checks. The captured starting tip, fees and template metadata are inputs. Replay alone cannot authenticate a chain's UTXO set or prove a past confirmation.
- [regtest.py](regtest.py) starts a separate walletless `btcpayserver/bitcoin:32.1` container with networking disabled. It uses `docker exec`, mines and submits actual blocks, runs the proposal and mempool tests, confirms the outputs and stops that container. Each invocation gets its own directory under `run/`. Use `python replay.py run/<directory>` on a fresh capture. The two miners save identical complete shared exits in separate subdirectories before hashing. Fresh shares and block heights can differ.
- The [Pair](Pair.ark) and [Solo](Solo.ark) compiler artifacts are included. To reproduce them use [arkadec 0.2.0](https://github.com/arkade-os/compiler/tree/5b9ccf1c5dd696a69e73066db843810606529464) with `arkadec Pair.ark --deny warnings -o Pair.json` and the equivalent for Solo. Compare code hashes and leaf assembly. Build timestamps may differ.

## From share to coinbase

1. **Start with the miner's own Bitcoin template.** [pool.py](pool.py) expects locally validated Core data including previous block, height, version, time, nBits, transactions, their fees and the witness commitment. The demonstration uses one isolated Core instance for both peers. Never accept a pool's fee total as independently verified input.
2. **Choose the share parent.** Each peer stores valid branches keyed by the raw double-SHA256 header hash. All shares use target `3 × 2^254 − 1`, easier than the regtest block target `0x207fffff` in compact notation. Equal target means equal work per share. More shares win. Equal depth breaks toward the lexicographically smaller raw digest. Candidates can extend a known fork, but local mining and signing require the best known parent. Headers and work are real. The tiny difficulty and four-share window are for testing.
3. **Compute the reward before hashing.** Use the last three ancestor shares plus the prospective finder, shortening the window at startup. The finder's key is known before the nonce. Count the share only after valid PoW. Subtract 2,000 sats per contract from subsidy plus transaction fees. Divide by the actual window length using integer arithmetic. Allocate leftover sats by largest remainder, breaking ties by ascending x-only key. Group repeated keys. Reject net amounts under 330 sats in this lab. No top-K selection, carried balances, pool commission or fixed PPS liability.
4. **Bind the history.** The coinbase scriptSig carries the BIP34 height, a SHA256 commitment and extranonce bytes. The commitment covers the versioned profile, window size, share target, parent digest and miner key. All recipients, amounts and the operator are also bound by the exact coinbase outputs. Changing the history changes the work. Side data provides the parent, miner key and any payout signatures. A hash alone cannot supply missing history.
5. **Validate the SV2 job.** [sv2.py](sv2.py) encodes and decodes `NewExtendedMiningJob`, `SetNewPrevHash` and `SubmitSharesExtended`. Each peer reconstructs the expected stripped coinbase prefix and suffix, full output order, Merkle path and header. It rejects a mismatch even if the submitted header meets target. The test harness inserts BIP141 witness data again for `submitblock`. The [Mining Protocol](https://github.com/stratum-mining/sv2-spec/blob/main/05-Mining-Protocol.md) specifies that serialization. The share history and exit exchange are additional protocol data.
6. **Publish independently.** After verifying a share, peers add it locally. Every network-target winner in the regtest run is submitted immediately to Core, including warm-up blocks. The harness passes binary frames in memory. It does not implement a listening pool, Noise, channel negotiation, ASIC integration, peer gossip or stock Job Declaration. [Job Declaration §6.4.3](https://github.com/stratum-mining/sv2-spec/blob/main/06-Job-Declaration-Protocol.md) lets the server designate a pool payment script. It does not define a decentralized work ledger.

## The two contracts

[contracts.mjs](contracts.mjs) instantiates the compiled artifacts with the TypeScript SDK's single-operator-key mode. It checks both exact leaf scripts and independently rebuilds the two-leaf Taproot output with the standard NUMS internal key. No one is meant to know an internal private key. A plain operator-only leaf, even a script-tweaked one, would break the design.

### Funding

The shared output contains the two net payouts plus one explicit fee budget.

```mermaid
flowchart LR
  R["Block subsidy + fees"] --> C["Coinbase at height H"]
  C --> U["Pair P2TR<br/>aliceSats + bobSats + 2000"]
  C --> W["SegWit commitment"]
```

### Independent contracts

In the Solo profile both miners still pool their work. Each miner can spend their own coin without the other miner.

```mermaid
flowchart LR
  C["Coinbase"] --> A["Solo A<br/>sats + 2000"]
  C --> B["Solo B<br/>sats + 2000"]
  A --> X["A signs after CSV"]
  B --> Y["B signs after CSV"]
  D["Separate direct send to A's script"] --> E["Separate outpoint<br/>no share credit"]
```

### Rejected intent

This redistribution conserves the sum and fails the exact amount checks.

```mermaid
flowchart LR
  U["Pair coin"] --> T["board rejected<br/>output 0 must equal aliceSats"]
  T --> A["A receives aliceSats minus 1"]
  T --> B["B receives bobSats plus 1"]
```

### Signing and recovery

Anyone can construct a proposed payment. The miner signatures are required by the actual Bitcoin leaves.

```mermaid
flowchart LR
  U["Shared coin"] --> P["Board<br/>A + B + tweaked operator"]
  P --> V["Intent names both VTXO scripts<br/>and exact values"]
  U --> X["Exit at H+120<br/>A + B signed before hashing"]
  X --> A["A's Bitcoin output"]
  X --> B["B's Bitcoin output"]
```

**Pair.** The group supports two payees, using Solo during single-payee startup and refusing a third distinct payee. Fix the complete coinbase and its txid. Both miners sign a version-2 Bitcoin transaction spending that txid and output index with sequence 120 and `SIGHASH_DEFAULT`. It pays two ordinary Taproot outputs under the miners' keys. Both miners verify and save the complete bytes before work. Either holder can publish without obtaining another signature. CSV alone does not turn a 2-of-2 into a unilateral spend. If the file disappears and the other miner vanishes, the remaining key is insufficient.

The [Taproot signature message](https://github.com/bitcoin/bips/blob/master/bip-0341.mediawiki#common-signature-message) binds the outpoint and outputs. A changed extranonce changes the txid. The original payout then fails verification. The paired profile freezes the four downstream bytes at zero. The test only rolls the header nonce. Header time or permitted version rolling could expand the search space without changing the txid. Replacing the fee set, witness commitment, height, share parent or output amounts can require a new signing exchange. An uncooperative payee can stall new jobs. A last signer can withhold the finished exit from another participant and mine privately. The local durability check demonstrates honest operation, not a fair exchange protocol.

**Solo.** Every payee gets a different output with a miner-plus-tweaked-operator path and a miner-only CSV path. There is no shared signature round. A rolled extranonce is fine because each miner can construct the exit after the block arrives. Each P2TR output adds 43 non-witness bytes before count adjustments. At 1,000 payees that is 43,000 vbytes, before settlement. At roughly 1,500 payees the 65,535-byte SV2 suffix limit becomes relevant. An open implementation needs an explicit size and small-payout policy. The lab rejects unsupported jobs.

**Arkade path.** The [compiler's explicit non-CSV leaf](https://github.com/arkade-os/compiler/blob/master/docs/language/tapscript.md) binds the operator to `board` and retains every owner signature. [The Arkade VM](https://github.com/arkade-os/emulator) checks a version-2 register proof with a zero-valued message input, exactly one funded input at index 1, no onchain destinations, one or two precise version-1 VTXO scripts and amounts, and a final zero-value non-witness output for the extension. The proof builder supplies the ARK packet. The script itself checks the last output's version and value. [vm/main.go](vm/main.go) also reconstructs the expected proof, checks the leaf, script binding and miner signatures. An extra output, a changed program, a one-sat cut and a missing signature each failed.

Bitcoin evaluates Schnorr signatures and CSV. It does not run the VM or check PPLNS. An operator that knows its own secret can derive the tweaked secret. Each owner must verify the actual batch commitment and their recoverable VTXO tree before releasing a Bitcoin boarding signature. The signed registration proof alone cannot transfer the coins. The Bitcoin exit and a completed batch would compete for the same outpoint. Only one can confirm.

**Timing.** [Coinbase maturity](https://github.com/bitcoin/bitcoin/blob/master/src/consensus/consensus.h) and [BIP68](https://github.com/bitcoin/bips/blob/master/bip-0068.mediawiki) run from the funding height. The earliest CSV exit here is H+120. A sequence-disabled, deliberately invalid control distinguished premature coinbase spend at H+99 from a script error at H+100. The real exit failed at H+119, passed at H+120, and failed again if a recipient was changed. The fee is fixed for the test. A production exit needs a fee-bumping plan, for example spending a miner output with CPFP.

## Original research questions

The [current experiment](README.md) addresses questions 2 and 3 under an explicit signer trust model. The first question still applies to all four profiles.

1. **Keep the individual-output variant as the reference.** Start with a P2Pool-style network, independent miner nodes and direct block publication. [P2Pool regenerates the coinbase](https://github.com/p2pool/p2pool/blob/master/p2pool/data.py#L351-L358) when checking shares. Use difficulty-weighted work if targets vary. Test partitions, stale shares, difficulty changes, withholding and Bitcoin reorgs. An isolated peer cannot tell whether an unseen share exists. Today's lab uses one frozen template at a time and trusts the driver to advance it.
2. **Prove full boarding with a real operator.** Adapt the [SDK's funded boarding test](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/test/e2e/arkade-board.test.ts) to a mature coinbase. Pin the operator, choose its accepted delay, account for [expiry margin](https://github.com/arkade-os/arkd/blob/0e9c3459f780c3c733c45bca42112604c5e62fee/internal/core/application/utils.go#L647-L674), check amount limits and fees, and give each miner independent batch verification. The 120-block deposit delay, 144-block VTXO delay, session key and 2,000-sat budget are fixtures. A large margin can eliminate the entire boarding window. Verify each VTXO through the indexer and prove an exit with the operator down.
3. **Investigate aggregate payout without unanimous online setup.** The [decentralized coinbase payout discussion](https://delvingbitcoin.org/t/decentralized-coinbase-payout-protocols-dcpp-a-framework-for-discussion/3060) covers payout-slot concentration and withholding. [Steven Roose's Ark tree proposal](https://delvingbitcoin.org/t/decentralized-coinbase-payout-protocols-dcpp-a-framework-for-discussion/3060/4) is the relevant longer-term direction. A Bitcoin template covenant such as draft [BIP119](https://github.com/bitcoin/bips/blob/master/bip-0119.mediawiki) could constrain a deterministic payout tree without binding each future coinbase txid. It would still need deterministic share validation, data availability, fees and a recovery design. This experiment assumes no new Bitcoin opcode.

For comparison, [ArkPool's own description](https://arkpool.org/) leaves work verification and payment with the operator. Signed receipts can expose an accounting discrepancy. A miner holding an enforceable transaction can collect even if the service disappears.
