# Recovering an ignored Stratum V2 share through Arkade

**Bitcoin regtest · 18 December 2026**

Three simulated rigs use the official SRI translator to open separate SV2 channels to one pool. The pool deliberately ignores Rig 03's scoring share. The test pauses the pool process and passes the miner's original 80-byte header to a separate, keyless Arkade client. Arkade credits the share, the pool resumes, and Rig 01 finds the block. The recovered miner receives one sixth of the distributable reward.

## Repeat the test

See [the prerequisites](README.md#run-the-experiment). No P2P network, hardware miner, public wallet, or external service is needed.

```sh
npm run demo:direct
node src/sri-demo.ts --drop-share --work 2 2 1 --no-browser
```

The optional `--work` values set the scoring shares submitted per rig. Each can be `1`–`32`, defaulting to `3 2 1`. The fault always targets the last scoring submission from Rig 03. The simulator holds that share for the final credit so one run exercises both recovery and window closure.

The build uses [SRI at revision `499b92f4`](https://github.com/stratum-mining/sv2-apps/tree/499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45). [The fault image](sri-lab/Dockerfile.ignore) applies [one patch](sri-lab/ignore-share.patch) to the pool. It recognizes a preselected extranonce, logs the incoming message, and returns before share handling. The translator is unchanged. The [baseline run](SRI.md) uses the unmodified pool and a signed receipt log.

Docker publishes loopback ports for the private regtest stack. The runner stops the services and preserves the stopped Compose project, its volumes, and the files under `run/`. The packaged capture replays without Docker:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
```

## From the dropped header to payment

1. **Agree on eligible work.** All three workers verify the opening job against the local Core template and the opening reward contract. [The manifest in `src/sri-round.ts`](src/sri-round.ts) reconstructs 32 distinct candidate header prefixes per worker. Each prefix fixes the worker-specific coinbase extranonce, Merkle root, previous block, version, bits, and time, leaving the four-byte nonce free. A depth-seven Merkle tree commits to the 96 candidates; the other 32 leaves are zero. Workers pin the [opening jobs, ledger script, and funding outpoint](evidence/direct/opening.json) before scoring.
2. **Fund the ledger offchain.** The regtest startup funds an Arkade CLI wallet. It sends 20,000 sats from an existing VTXO to the ledger's regtest Arkade address. Those sats remain locked in every successor. The ledger receives no part of the block reward. The fixture extends the VTXO expiry to 480 regtest blocks and uses a private Docker subnet.
3. **Observe the omitted submission.** The [pool log](evidence/direct/pool.log) contains `SRI_LAB_IGNORED` for the [exact Rig 03 submission](evidence/direct/ignored.json). Its [translator log](evidence/direct/score-2.log) lacks an upstream success for sequence 1. The SV1 reply can succeed locally before the pool acts. The channel counters stayed at zero accepted and zero rejected.
4. **Submit the work directly.** The test pauses the SRI container, checks Docker's paused state, then calls [the keyless client](src/share-ledger.ts) with the latest ledger outpoint, the candidate proof, and the miner's original nonce. It connects only to the Arkade operator and indexer with no wallet identity. The same client relays the other five shares individually. No application-level signature or receipt from the pool enters the contract.
5. **Lock in the result.** [ShareLedger.ark](ShareLedger.ark) verifies membership, hashes the full header twice, checks the regtest scoring interval, and refuses a slot already used. Packet 114 carries a 128-byte credit bitmap and a four-byte little-endian count. Exactly one zero byte changes to one. The count must increase by one, and the successor retains the same script and amount. Every update requires the function-tweaked Arkade operator signature. A seventh valid candidate fails once the count reaches six. Arkade also rejects invalid work, a changed beneficiary, a duplicate, and erasure of an earlier credit. See [the signed updates and recorded refusals](evidence/direct/ledger.json).
6. **Construct the next payout.** Workers authenticate the ledger lineage, count credited slots per miner, and split the net reward with deterministic rounding. The payout contract binds the epoch, original funding outpoint, final ledger transaction ID, and state through the round tag. Workers reject a substituted payout job. The Bitcoin script does not query Arkade; the link is checked by the mining clients.
7. **Settle and exit.** Rig 01 submits the winning block through SRI. The [single spendable coinbase output](evidence/direct/bitcoin-block.hex) at height 301 is eligible at 401. The [batch commitment](evidence/direct/claims.json) consumes it at 402, creating one 1,249,998,000-sat claim VTXO after the 2,000-sat fee. Miners sign destination-bound authorizations. [Rig 03's claim](evidence/direct/redemptions.json) pays 208,333,000 sats. The test stops `arkd`, its signer, and its wallet, then publishes the five required ancestors with fee sponsorship. At 412, [Rig 03's withdrawal](evidence/direct/claim-exit.json) pays 208,332,000 sats after a 1,000-sat fee.

## What the evidence proves

[The TypeScript verifier](src/sri-verify.ts) matches the header in the ignored submission against the header in the signed credit. [The Go VM](vm/claims.go) checks the authenticated parent, checkpoint, and Arkade transaction, requires one operator signature on each of the two ledger spends, and executes the actual ledger function. It also checks the downstream claim transitions and signatures. The dashboard and logs support inspection. Transaction signatures do not independently attest to Docker's pause state or network routing.

Bitcoin Core reported the same tip and empty mempool at sequence 47 before funding and after closing the ledger. [The captured headers and transaction IDs](evidence/direct/chain.json) cover blocks 301–412. The verifier checks the chain, Merkle roots, reward maturity, batch, exit path, and withdrawal, and excludes funding, credit, and checkpoint transaction IDs from the blocks. The only non-coinbase transactions in this capture were the payout batch, five unroll transactions with five sponsors, and the final withdrawal.

## Limits

- The contract checks a precommitted 76-byte prefix and the nonce. Clients validate the underlying jobs and beneficiary mapping. The simulator selects non-winning hashes with most significant byte `0x80`–`0xbf`, then solves a separate network-valid winner. This is a fixed-target, empty-template regtest exercise with no continuous accounting or variable difficulty.
- A competing valid credit can fill the six-slot window first. The test holds the ignored share for the final credit so the recovery and closure paths run together.
- Only an actual spend advancing the pinned ledger counts. Sending another coin to the same address does not change the ledger. The small test balance is separate from the block reward.
- The live run uses three SRI workers and one frozen template. It does not implement a peer-to-peer share network, production renewal, or fee policy.
