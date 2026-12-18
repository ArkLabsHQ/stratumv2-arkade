# A single coinbase payout for 100 miners

**Regtest result, 14 December 2026.** Bitcoin Core 31.0 and arkd v0.9.27 accepted one spendable coinbase output and a subsequent batch creating 100 spendable VTXOs. The registration, batch and tree required zero miner signatures. After stopping the operator, signer and operator wallet, two miners withdrew independently. The other 98 outputs remained unspent at the expected amounts.

**This removes the pool's payout key. It leaves a pre-boarding trust and availability problem.** A separate delegate and the operator sign the boarding input. Together they can divert it. Either can refuse. A delayed emergency spend requires all 100 owners to cooperate. A production pool needs a better answer for stalled boarding.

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
    operator + delegate sign boarding
                 |
    confirmed batch and signed virtual transaction
                 |
    100 VTXOs    1,249,998,000 sats     2,000-sat boarding fee
```

[The driver](many.py) cycles over [100 fixture public keys](miners.json). It constructs binary Stratum V2 extended jobs and share submissions, rolls extranonces, submits each network-target winner to Bitcoin Core and boards the first winner with a full 128-share window. [The peer](pool.py) checks the parent, proof of work, miner key, reconstructed template and resulting coinbase. The snapshot contains 128 shares ending at height 389. The last block included no transaction fees.

| Shares per miner | Miners | Individual VTXO, sats | Group total, sats |
|---:|---:|---:|---:|
| 2 | 28 | 19,531,219 | 546,874,132 |
| 1 | 20 | 9,765,610 | 195,312,200 |
| 1 | 52 | 9,765,609 | 507,811,668 |
| **128 total** | **100** | | **1,249,998,000** |

Each share has equal expected work. After the fixed fee, the peer assigns integer amounts by largest remainder with key order breaking ties. Variable difficulty would need work weighting. The profile admits 1–100 distinct miners, including during startup. The 101st distinct payee in a window causes job rejection. The present contract has a fixed upper bound.

### What gets committed

[Many.ark](Many.ark) takes a count, net amount, payout digest, delegate and delayed recovery public key. [The SDK adapter](contracts.mjs) sorts by x-only miner key and derives each miner's actual Arkade VTXO program. The digest covers all payout entries in order.

```text
h[0]   = SHA256(UTF8("sv2/arkade/payouts/v1"))
h[i+1] = SHA256(h[i] || witness_program_32[i] || amount_sat_LE64[i])
```

The miner independently derives the expected Taproot output before hashing. The program and its arguments affect the tweaked operator key. The only other leaf is the delayed recovery leaf. At registration Arkade Script checks the proof type, funding value, output count and ordered digest, including every v1 program and amount. A zero-value extension follows the payouts. The count and digest are part of the address calculation. A pool-supplied digest by itself proves no work.

The operator rejected a one-sat shift from the first to last recipient and a changed last destination, both with valid delegate signatures. [Offline replay](replay.py) rechecks the digest independently in Python and runs the Go Arkade VM on the actual vector, a transfer, a changed script, a missing entry, a duplicate and a reversed order.

### What scales and what costs more

| Measurement from the capture | Size |
|---|---:|
| Spendable coinbase output | 43 bytes |
| Full SV2 extended job in the winning template | 203 bytes |
| Arkade program, carried outside the coinbase | 2,999 bytes |
| Unsigned boarding proof transaction | 7,420 bytes |
| Registration PSBT | 8,473 bytes |
| Virtual transaction if unrolled | 7,409 vB |

The successful batch needed no increase to arkd's proof weight limit. The mining output stays constant in size. Deriving and verifying the payout list, distributing it and registering the intent all scale with the recipient count.

[arkd groups receivers of an intent into the same leaf](https://github.com/arkade-os/arkd/blob/v0.9.27/internal/infrastructure/tx-builder/covenantless/utils.go#L44-L100). This batch had **one signed virtual transaction** with 100 payment outputs, a 3,017-byte extension script and a P2A anchor. Even the first unilateral exit publishes that entire transaction. The experiment paid 15,000 sats from a separate fee wallet for the package. Individual withdrawals then cost 1,000 sats each and required a five-block relative delay. A direct 100-output coinbase would cost 4,300 bytes in payout outputs alone. The shared approach saves coinbase space and delivers Ark balances. A forced unroll can cost more overall. The test used local relay settings and does not establish propagation on other nodes.

### Where miners still depend on others

- **Share visibility.** The fixture uses one driver and an independent offline replay. It simulates 100 payout identities. An actual deployment would need independent validating miners, share gossip, fork handling, a block publication path and a fee policy. A withheld share may never be visible. The pool cannot replace the split for the same accepted work history.
- **Before boarding.** Bitcoin enforces two signatures, one from the delegate and one from the tweaked operator key. The Arkade VM runs on the operator side. The two parties can collude, and the test runs both roles on the same host. The delayed leaf at H+180 uses a [MuSig2 aggregate](https://github.com/bitcoin/bips/blob/master/bip-0327.mediawiki) of the ordered miner keys lifted with even Y. Its single signature would require cooperation of every miner and corresponding parity-normalized secrets. Only the key and script were constructed and checked. The lab did not run a 100-party signing ceremony. Losing one miner can prevent this rescue. Reducing the quorum would give a subset power over the whole mature reward.
- **After boarding.** The executor verifies the signed transaction and saves it before final boarding authorization. An offline miner needs the signed path in time to act before expiry. The test kept a local copy. Production use would require replicated availability and monitoring. The tree signer, delegate and operator must be considered in the trust model. Independent withdrawals use only the corresponding miner key once the signed branch is available.

## Replay or rerun

Use Python 3.11+, Node 24, npm and Go 1.27.4. The compiled artifact [Many.json](Many.json) is included. To rebuild with arkadec 0.2.0 use `arkadec Many.ark --deny warnings -o Many.json`.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
python replay.py
```

[The capture](evidence/many.json) includes the share sequence, coinbase, prevouts, commitment, proof and VTXOs. [Recovery evidence](evidence/many-recovery.json) includes the unroll package and the first and last miners' withdrawals. [The public audit](manyaudit.mjs) verifies both boarding signatures, the signed tree, the 100 distinct VTXO outpoints and both selected CSV spends. Chain state and historical service status require a live node to observe.

For a new local stack install Docker with Compose and Git. Run `python many.py`. The [stack helper](stack.py) creates an isolated project with loopback ports. It advances the chain past the regtest halving for operator liquidity. The script stops the services on completion and keeps the evidence locally. Run `python replay.py run/offline-XXXXXXXX` with the printed evidence directory. All identities and funds are disposable fixtures. See the [earlier two-recipient experiment](README.md) for the operator-only comparison.
