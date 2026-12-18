# Baseline experiments with miner-signed recovery

**Research result · Bitcoin Core regtest · 14 December 2026**

These two earlier experiments ask for independent recovery even if boarding never happens. Pair uses a pre-signed exit and Solo uses separate outputs. For the shared coinbase with offline payees, live boarding, and independent exits after boarding, see the [current experiment](README.md) and the [100-miner experiment](HUNDRED.md). The statements below apply only to Pair and Solo.

The pool relays data and has no spending key, fee output, share database, or authority to choose a payout in this prototype. Each miner validates the job, follows the share history, and can publish a winning block.

## The decisive experiment

I replaced a miner payout script with the operator's key, keeping the value and rebuilding the Merkle root. Bitcoin Core accepted the altered block as a [proposal without a PoW check](https://github.com/bitcoin/bitcoin/blob/master/src/rpc/mining.cpp). The miner refused the same bytes **before mining**. A separate test produced a header meeting the regtest network target for a diverted job. The share verifier still gave it zero credit.

That identifies where each guarantee comes from.

| Decision | Enforced by | Mechanism |
|---|---|---|
| Which work earns shares | Each miner validates a chain of Bitcoin headers at the share target | Forks, visibility, and network timing determine which branch is seen |
| Which payees and amounts enter a job | Each miner derives the full coinbase from the chain and a local block template | A miner can expend its own work outside this protocol |
| Whether a funded output can be redirected | Bitcoin checks every required signature, including each affected miner's | All required owners must authorize a different spend |
| Whether an Arkade intent matches the split | Arkade Script checks destinations, versions, amounts, and proof shape; miners sign the proof | The operator validates the intent and cannot spend alone |
| Whether the miner can get BTC without Arkade | A previously signed payout transaction or the miner's own CSV leaf | Maturity, reorgs, data loss, fees, and confirmation delays apply |

### Measured payouts

The scheduled miners submitted A, A, B, A. Each share had the same target. Core included a transaction paying 12,345 sats of fees in each final block. The two examples straddle the regtest subsidy halving at height 150. All amounts below are test sats.

| Captured run | Height | Subsidy + fees | Bitcoin exit fee | A received | B received |
|---|---:|---:|---:|---:|---:|
| [One shared contract](evidence/pair.json) | 107 | 5,000,012,345 | 2,000 | 3,750,007,759 | 1,250,002,586 |
| [Two independent contracts](evidence/solo.json) | 230 | 2,500,012,345 | 4,000 | 1,875,006,259 | 625,002,086 |

Core mined the exits. The harness read back each confirmed output's script and value. The shared coinbase is `0821bc906ea9b4680c216cd02e75a53d4311be585aa36d92d231a568ad34d2e5:0`. Its signed payout transaction is `49b2be4ed0e349e9eb0b7b390bd398f4ff67c9a9c0e526814151af5db13bc0e3`. These IDs belong to a disposable local chain.

**Arkade evidence stops at registration proof verification.** The SDK built and signed the actual intent PSBTs. Go checked the Taproot commitments, ran the Arkade VM, and verified the miners' signatures while exempting the tweaked operator key. The test did not submit to `arkd`, cosign a batch, issue VTXOs, or exercise an Arkade unilateral unroll. The confirmed payouts above used the Bitcoin exits.

## Run or inspect

Requirements: Node 24+ with npm, Go with the 1.27.4 toolchain available, and Docker for fresh mining. Tested with Node 24.22.1, Arkade SDK 0.5.22, the dependencies in [go.mod](vm/go.mod), and Bitcoin Core 32.1. All keys are public deterministic fixtures.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run replay
node src/regtest.ts
```

- [`src/replay.ts`](src/replay.ts) needs no private keys, running node, or Docker. It reconstructs the recorded branch, validates transaction IDs, witness commitments, jobs, PoW, outputs, and exit signatures, and reruns the intent checks. The captured starting tip, fees, and template metadata are inputs.
- [`src/regtest.ts`](src/regtest.ts) starts a walletless `btcpayserver/bitcoin:32.1` container with networking disabled. It uses `docker exec`, mines and submits actual blocks, runs the proposal and mempool tests, confirms outputs, and stops the container. Each invocation gets its own directory under `run/`. Pass a fresh capture directory to `node src/replay.ts`.
- The [Pair](Pair.ark) and [Solo](Solo.ark) compiler artifacts are included. To reproduce them, use [arkadec 0.2.0](https://github.com/arkade-os/compiler/tree/5b9ccf1c5dd696a69e73066db843810606529464) with `arkadec Pair.ark --deny warnings -o Pair.json` and the equivalent for Solo.

## From share to coinbase

1. **Start with the miner's own Bitcoin template.** [`src/pool.ts`](src/pool.ts) expects locally validated Core data including previous block, height, version, time, nBits, transactions, their fees, and the witness commitment.
2. **Choose the share parent.** Each peer stores valid branches keyed by the raw double-SHA256 header hash. All shares use target `3 × 2^254 − 1`, easier than the regtest block target `0x207fffff` in compact notation. Equal target means equal work per share. Equal depth breaks toward the lexicographically smaller raw digest.
3. **Compute the reward before hashing.** Use the last three ancestor shares plus the prospective finder, shortening the window at startup. The finder's key is known before the nonce. Count the share only after valid PoW. Subtract 2,000 sats per contract from subsidy plus transaction fees. Divide by the actual window length using integer arithmetic. Allocate leftover sats by largest remainder, breaking ties by ascending x-only key. Group repeated keys.
4. **Bind the history.** The coinbase scriptSig carries the BIP34 height, a SHA256 commitment, and extranonce bytes. The commitment covers the versioned profile, window size, share target, parent digest, and miner key. All recipients, amounts, and the operator are bound by the exact coinbase outputs. Changing the history changes the work.
5. **Validate the SV2 job.** [`src/sv2.ts`](src/sv2.ts) encodes and decodes `NewExtendedMiningJob`, `SetNewPrevHash`, and `SubmitSharesExtended`. Each peer reconstructs the expected stripped coinbase prefix and suffix, full output order, Merkle path, and header. It rejects a mismatch even if the submitted header meets target. The [Mining Protocol](https://github.com/stratum-mining/sv2-spec/blob/main/05-Mining-Protocol.md) specifies the serialization.
6. **Publish independently.** After verifying a share, peers add it locally. Every network-target winner in the regtest run is submitted immediately to Core, including warm-up blocks. The harness passes binary frames in memory. It does not implement a listening pool, Noise, channel negotiation, ASIC integration, peer gossip, or stock Job Declaration.

## The two contracts

[`src/contracts.ts`](src/contracts.ts) instantiates the compiled artifacts with the Arkade SDK's single-operator-key mode. It checks both exact leaf scripts and independently rebuilds the two-leaf Taproot output with the standard NUMS internal key.

### Funding

The shared output contains the two net payouts plus one explicit fee budget.

```mermaid
flowchart LR
  R["Block subsidy + fees"] --> C["Coinbase at height H"]
  C --> U["Pair P2TR<br/>aliceSats + bobSats + 2000"]
  C --> W["SegWit commitment"]
```

### Independent contracts

In Solo, both miners still pool work, and each miner can spend their own coin without the other miner.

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

```mermaid
flowchart LR
  U["Shared coin"] --> P["Board<br/>A + B + tweaked operator"]
  P --> V["Intent names both VTXO scripts<br/>and exact values"]
  U --> X["Exit at H+120<br/>A + B signed before hashing"]
  X --> A["A's Bitcoin output"]
  X --> B["B's Bitcoin output"]
```

**Pair.** The group supports two payees, using Solo during single-payee startup and refusing a third distinct payee. Fix the complete coinbase and its txid. Both miners sign a version-2 Bitcoin transaction spending that txid and output index with sequence 120 and `SIGHASH_DEFAULT`. It pays two ordinary Taproot outputs under the miners' keys. Both miners verify and save the complete bytes before work. Either holder can publish without obtaining another signature. CSV alone does not turn a 2-of-2 into a unilateral spend.

The [Taproot signature message](https://github.com/bitcoin/bips/blob/master/bip-0341.mediawiki#common-signature-message) binds the outpoint and outputs. A changed extranonce changes the txid. The original payout then fails verification. The paired profile freezes the four downstream bytes at zero. The test rolls the header nonce. Header time or permitted version rolling could expand the search space without changing the txid. Replacing the fee set, witness commitment, height, share parent, or output amounts requires a new signing exchange.

**Solo.** Every payee gets a different output with a miner-plus-tweaked-operator path and a miner-only CSV path. There is no shared signature round. A rolled extranonce works because each miner can construct the exit after the block arrives. Each P2TR output adds 43 non-witness bytes before count adjustments. At 1,000 payees that is 43,000 vbytes before settlement. At roughly 1,500 payees, the 65,535-byte SV2 suffix limit becomes relevant.

**Arkade path.** The [compiler's explicit non-CSV leaf](https://github.com/arkade-os/compiler/blob/master/docs/language/tapscript.md) binds the operator to `board` and retains every owner signature. [The Arkade VM](https://github.com/arkade-os/emulator) checks a version-2 register proof with a zero-valued message input, exactly one funded input at index 1, no onchain destinations, one or two precise version-1 VTXO scripts and amounts, and a final zero-value non-witness output for the extension. The proof builder supplies the Arkade packet. The script itself checks the last output's version and value. [vm/main.go](vm/main.go) also reconstructs the expected proof, checks the leaf, script binding, and miner signatures. An extra output, a changed program, a one-sat cut, and a missing signature each failed.

**Timing.** [Coinbase maturity](https://github.com/bitcoin/bitcoin/blob/master/src/consensus/consensus.h) and [BIP68](https://github.com/bitcoin/bips/blob/master/bip-0068.mediawiki) run from the funding height. The earliest CSV exit here is H+120. A sequence-disabled, deliberately invalid control distinguished premature coinbase spend at H+99 from a script error at H+100. The real exit failed at H+119, passed at H+120, and failed again if a recipient was changed. The fee is fixed for the test.

## Original research questions

The [current experiment](README.md) addresses questions 2 and 3. The first question still applies to all four profiles.

1. **Keep the individual-output variant as the reference.** Start with a P2Pool-style network, independent miner nodes, and direct block publication. [P2Pool regenerates the coinbase](https://github.com/p2pool/p2pool/blob/master/p2pool/data.py#L351-L358) when checking shares. Use difficulty-weighted work if targets vary. Test partitions, stale shares, difficulty changes, and reorgs. The lab uses one frozen template at a time.
2. **Prove full boarding with a real operator.** Adapt the [SDK's funded boarding test](https://github.com/arkade-os/ts-sdk/blob/master/packages/sdk/test/e2e/arkade-board.test.ts) to a mature coinbase. Pin the operator, choose its accepted delay, account for [expiry margin](https://github.com/arkade-os/arkd/blob/0e9c3459f780c3c733c45bca42112604c5e62fee/internal/core/application/utils.go#L647-L674), check amount limits and fees, and give each miner independent batch verification. Verify each VTXO through the indexer and prove an exit with the operator down.
3. **Investigate aggregate payout without unanimous online setup.** A tree-based coinbase payout proposal and a Bitcoin template covenant such as draft [BIP119](https://github.com/bitcoin/bips/blob/master/bip-0119.mediawiki) could constrain a deterministic payout tree without binding each future coinbase txid. It would still need deterministic share validation, data availability, fees, and a recovery design. This experiment assumes no new Bitcoin opcode.
