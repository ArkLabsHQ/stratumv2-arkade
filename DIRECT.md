# Recovering an ignored Stratum V2 share through Arkade

**Bitcoin regtest · 18 December 2026**

Three simulated rigs use the official SRI translator to open separate SV2 channels to one pool. The pool deliberately ignores Rig 03's only scoring share. The test pauses the pool process and passes the miner's original 80-byte header to a separate, keyless Arkade client. After the operator credits the share, the pool resumes and Rig 01 finds the block. The recovered miner gets one sixth of the distributable reward.

## Repeat the test

See [the prerequisites](README.md#run-the-experiment). No P2P network, hardware miner, public wallet or existing service is needed.

```sh
python sri_demo.py --drop-share
python sri_demo.py --drop-share --work 2 2 1 --no-browser
```

The optional arguments set the number of submitted scoring shares per rig. Each can submit 1–32. The fault always targets the last scoring submission from Rig 03. The simulator holds it for the last available credit so the test exercises recovery and automatic closure in one run. Real miners could race for the final credit.

The build uses [SRI at revision 499b92f4](https://github.com/stratum-mining/sv2-apps/tree/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45). [The separate fault image](sri-lab/Dockerfile.ignore) applies [one patch](sri-lab/ignore-share.patch) to the pool. It recognizes a preselected extranonce, logs the complete incoming message and returns before share handling. The translator is unchanged. The [baseline run](SRI.md) still uses the unmodified pool and a signed receipt log.

On a fresh run, Docker publishes loopback ports for the private regtest stack. The runner stops the services but preserves the stopped Compose project, its volumes and the files in `run/`. Use the printed path for the live capture. The packaged capture has this replay command.

```sh
npm ci --ignore-scripts --no-audit --no-fund
python sri_verify.py evidence/direct
```

## From the dropped header to payment

1. **Agree on eligible work.** All three workers verify the opening job against the local Core template and the opening reward contract. [The manifest](sri_direct.py) reconstructs 32 distinct candidate header prefixes per worker. Each prefix fixes the worker-specific coinbase extranonce, Merkle root, previous block, version, bits and time, leaving the four-byte nonce free. A depth-seven Merkle tree commits the 96 candidates. Its other 32 leaves are zero. Workers pin the [opening jobs, ledger script and funding outpoint](evidence/direct/opening.json) before scoring. The six-credit limit is independent of the allocation by miner.
2. **Fund the ledger offchain.** The standard regtest startup already funds an Arkade CLI wallet. It sends 20,000 sats from its existing VTXO to the ledger's regtest Arkade address. Those sats remain locked in every successor. Only this test balance has a delayed delegate rescue path. The ledger receives no part of the block reward. The fixture extends the VTXO expiry to 480 regtest blocks and uses a private Docker subnet.
3. **Observe actual censorship.** The [pool log](evidence/direct/pool.log) contains `SRI_LAB_IGNORED` for the [exact Rig 03 submission](evidence/direct/ignored.json). Its [translator log](evidence/direct/score-2.log) lacks an upstream success for sequence 1. The SV1 reply can succeed locally before the pool has acted. The channel counters stayed at zero accepted and zero rejected.
4. **Submit the work directly.** The test pauses the SRI container, checks Docker's paused state, then calls [the client](share-ledger.mjs) with the latest ledger outpoint, the candidate proof and the miner's original nonce. It connects solely to the Arkade operator and indexer with no wallet identity. The same client relays the other five shares individually. No application-level signature or receipt from the pool enters the contract. SRI still uses its usual authenticated transport.
5. **Lock in the result.** The [credit contract](ShareLedger.ark) verifies membership, hashes the full header twice, checks the regtest scoring interval and refuses a slot already used. Packet 114 carries a 128-byte credit bitmap and a four-byte little-endian count. Exactly one zero byte changes to one. The count must increase by one, and the successor retains the same script and amount. Every update requires the function-tweaked Arkade operator signature. A seventh valid candidate fails once the count reaches six. The operator also rejected invalid work, a changed beneficiary, a duplicate and erasure of an earlier credit. See the [signed updates and recorded refusals](evidence/direct/ledger.json).
6. **Construct the next payout.** Workers authenticate the actual ledger lineage, count the credited slots per miner and split the net reward with deterministic rounding. The payout contract binds the epoch, original funding outpoint, final ledger transaction ID and state through the round tag. Workers reject a substituted payout job. The pool can stop serving jobs. It cannot change that payout without the verifying workers noticing. This link is checked by the mining clients. The Bitcoin script has no global lookup into Arkade.
7. **Settle and exit.** Rig 01 submits the winning block through SRI. The [single spendable coinbase output](evidence/direct/bitcoin-block.hex) at 301 is eligible at 401. The [batch commitment](evidence/direct/claims.json) consumes it at 402, creating one 1,249,998,000-sat claim VTXO after the 2,000-sat fee. Miners sign their own destination-bound authorizations. [Rig 03's claim](evidence/direct/redemptions.json) pays 208,333,000 sats. The test stops arkd, its signer and wallet, then publishes the five required ancestors with fee sponsorship. At 412, [Rig 03's withdrawal](evidence/direct/claim-exit.json) pays 208,332,000 sats after a 1,000-sat fee. A separate test wallet pays 75,000 sats for the five fee-paying children.

## What the evidence proves

[The verifier](sri_verify.py) matches the header in the ignored submission against the one in the signed credit. [The Go VM](vm/claims.go) checks the authenticated parent, checkpoint and Arkade transaction, requires exactly one operator signature on each of the two spends, and executes the actual ledger function. It also checks the downstream claim transitions and signatures. The dashboard and log are useful for inspection. Transaction signatures do not independently attest to Docker's pause state, network routing or what another user might have seen.

Bitcoin Core reported the same tip and the same empty mempool at sequence 47 before funding and after closing the ledger. [The captured headers and transaction IDs](evidence/direct/chain.json) cover blocks 301–412. The verifier checks the chain, Merkle roots, reward maturity, batch, exit path and withdrawal, and excludes the funding, credit and checkpoint transaction IDs from the blocks. The only non-coinbase transactions in this capture were the payout batch, five unroll transactions with five sponsors and the final withdrawal. The normal startup funding, eventual boarding and withdrawal still use Bitcoin.

## Limits

- The contract checks a precommitted 76-byte prefix and the nonce. Clients validate the underlying jobs and beneficiary mapping. The simulator selects non-winning hashes with most significant byte 0x80–0xbf, then solves a separate network-valid winner. This is a fixed-target, empty-template regtest exercise. It does not implement continuous pool accounting, variable difficulty, changing tips or unbounded job admission.
- The pool can withhold jobs, and a competing valid credit can fill the window first. Recovery requires timely access to the manifest, current VTXO, indexer and a cooperative Arkade operator. The operator can censor submissions, withhold data or present conflicting preconfirmations. There is no independent proof of private delivery time. See [Arkade's trust model](https://docs.arkadeos.com/learn/concepts/security-and-trust-model).
- Only an actual spend advancing the pinned ledger counts. Sending another coin to the same address does not change it. The small test balance is kept separate from the payout path. There is no production renewal, pruning or recovery service for the ledger.
- The operator and delegate still authorize boarding and claims. They can stall or collude. The miner obtains an independent exit after receiving a signed payout and its transaction history. The [earlier claim study](CLAIMS.md) describes the growing exit cost and all-original-miners emergency path.
