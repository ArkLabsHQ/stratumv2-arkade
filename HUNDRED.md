# A single coinbase payout for 100 miners

**Regtest result, 14 December 2026.** Bitcoin Core 31.0 and `arkd` v0.9.27 accepted one spendable coinbase output and a subsequent batch creating 100 spendable VTXOs. Registration, batch, and tree construction required zero miner signatures. After stopping the Arkade operator, signer, and wallet, two miners withdrew independently. The other 98 outputs remained unspent at the expected amounts.

## From 128 shares to one output

```text
128 equal-work shares, including the block finder
                 |
       100 distinct miner keys
                 |
   ordered amounts and VTXO scripts
                 |
    one 32-byte payout commitment
                 |
  coinbase #0    1,250,000,000 sats     #1 zero-value SegWit commitment
                 |
            maturity
                 |
    Arkade operator + delegate sign boarding
                 |
    confirmed batch and signed virtual transaction
                 |
    100 VTXOs    1,249,998,000 sats     2,000-sat boarding fee
```

[The driver](src/many.ts) cycles over [100 fixture public keys](miners.json). It constructs binary Stratum V2 extended jobs and share submissions, rolls extranonces, submits each network-target winner to Bitcoin Core, and boards the first winner with a full 128-share window. [The peer](src/pool.ts) checks the parent, proof of work, miner key, reconstructed template, and resulting coinbase. The snapshot contains 128 shares ending at height 389. The last block included no transaction fees.

| Shares per miner | Miners | Individual VTXO, sats | Group total, sats |
|---:|---:|---:|---:|
| 2 | 28 | 19,531,219 | 546,874,132 |
| 1 | 20 | 9,765,610 | 195,312,200 |
| 1 | 52 | 9,765,609 | 507,811,668 |
| **128 total** | **100** | | **1,249,998,000** |

Each share has equal expected work. After the fixed fee, the peer assigns integer amounts by largest remainder with key order breaking ties. Variable difficulty would need work weighting. The profile admits 1–100 distinct miners, including during startup. The 101st distinct payee in a window causes job rejection. The contract has a fixed upper bound.

### What gets committed

[Many.ark](Many.ark) takes a count, net amount, payout digest, delegate, and delayed recovery public key. [The SDK adapter](src/contracts.ts) sorts by x-only miner key and derives each miner's actual Arkade VTXO program. The digest covers all payout entries in order.

```text
h[0]   = SHA256(UTF8("sv2/arkade/payouts/v1"))
h[i+1] = SHA256(h[i] || witness_program_32[i] || amount_sat_LE64[i])
```

The miner independently derives the expected Taproot output before hashing. The program and its arguments affect the tweaked operator key. The other leaf is the delayed recovery leaf. At registration, Arkade Script checks the proof type, funding value, output count, and ordered digest, including every v1 program and amount. A zero-value extension follows the payouts. The count and digest are part of the address calculation.

The live operator rejected a one-sat shift from the first to last recipient and a changed last destination, both with valid delegate signatures. [Offline replay](src/replay.ts) rechecks the digest independently and runs the Go Arkade VM on the actual vector, a transfer, a changed script, a missing entry, a duplicate, and a reversed order.

### What scales and what costs more

| Measurement from the capture | Size |
|---|---:|
| Spendable coinbase output | 43 bytes |
| Full SV2 extended job in the winning template | 203 bytes |
| Arkade program, carried outside the coinbase | 2,999 bytes |
| Unsigned boarding proof transaction | 7,420 bytes |
| Registration PSBT | 8,473 bytes |
| Virtual transaction if unrolled | 7,409 vB |

The successful batch needed no increase to `arkd`'s proof weight limit. The mining output stays constant in size. Deriving and verifying the payout list, distributing it, and registering the intent scale with the recipient count.

[arkd groups receivers of an intent into the same leaf](https://github.com/arkade-os/arkd/blob/v0.9.27/internal/infrastructure/tx-builder/covenantless/utils.go#L44-L100). This batch had **one signed virtual transaction** with 100 payment outputs, a 3,017-byte extension script, and a P2A anchor. Even the first unilateral exit publishes that entire transaction. The experiment paid 15,000 sats from a separate fee wallet for the package. Individual withdrawals then cost 1,000 sats each and required a five-block relative delay. A direct 100-output coinbase would cost 4,300 bytes in payout outputs alone. The shared approach saves coinbase space and delivers Arkade balances. A forced unroll can cost more overall.

## Design boundaries

- **Share visibility.** The fixture uses one driver and an independent offline replay with 100 payout identities. An actual deployment needs independent validating miners, share exchange, fork handling, block publication, and a fee policy.
- **Boarding leaf.** Bitcoin enforces two signatures: one from the delegate and one from the tweaked Arkade operator key. The Arkade VM runs on the operator side. The delayed leaf at H+180 uses a [MuSig2 aggregate](https://github.com/bitcoin/bips/blob/master/bip-0327.mediawiki) of the ordered miner keys lifted with even Y. The lab constructs and checks the key and script; it does not execute a 100-party signing ceremony.
- **After boarding.** The executor verifies the signed transaction and saves it before final boarding authorization. The test keeps a local copy. Independent withdrawals use only the corresponding miner key once the signed branch is available.

## Replay or rerun

Requirements: Node 24+, npm, Go 1.27.4, Git, and Docker with Compose for a fresh run. The compiled artifact [Many.json](Many.json) is included. To rebuild with `arkadec` 0.2.0, run `arkadec Many.ark --deny warnings -o Many.json`.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run replay
```

[The capture](evidence/many.json) includes the share sequence, coinbase, prevouts, commitment, proof, and VTXOs. [Recovery evidence](evidence/many-recovery.json) includes the unroll package and the first and last miners' withdrawals. [The public audit](src/manyaudit.ts) verifies both boarding signatures, the signed tree, the 100 distinct VTXO outpoints, and both selected CSV spends.

For a new local stack, run `npm run many`. [The stack helper](src/stack.ts) creates an isolated project with loopback ports, advances the chain past the regtest halving for operator liquidity, stops the services on completion, and preserves the evidence directory. Pass the printed directory to `node src/replay.ts`.
