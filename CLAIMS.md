# A single Arkade VTXO for miner-authorized claims

**Regtest, 15 December 2026.** A winning coinbase paid one Taproot contract, which boarded into **one** contract VTXO. We redeemed 128 independently signed authorizations from that balance in sequence. The last spend paid the final miner and left zero change. A second use of a paid ticket failed on the next VTXO. The pool had no authorization key.

**The miner chooses where to receive. The share history fixes how much. The evolving Merkle root records what is still owed.** `CHECKSIGFROMSTACK` verifies consent. A signature is reusable data; spending the current outpoint and deleting the paid leaf supply the single-use property.

## How a claim works

```text
160 verified fixed-target shares -> 128 payees
       |
one coinbase P2TR, 312,500,000 sats + zero-value witness commitment
       | wait for maturity, spend into an Arkade batch, 2,000-sat intent fee
       v
VTXO 0   312,498,000 sats   root R0
       | ticket for slot 1 + proof against R0
       +-----> miner 1 payslip     1,953,113 sats
       v
VTXO 1   310,544,887 sats   root R1, slot 1 empty
       | ticket for slot 0 + updated proof against R1
       +-----> miner 0 payslip     1,953,113 sats
       v
VTXO 2   308,591,774 sats   root R2, slots 1 and 0 empty
       ...
last claim -> one payment, empty root and no continuation
```

[The mining peer](src/pool.ts) verifies the local template, parent share, and header, derives the window, aggregates by x-only miner key, and sorts miners by key. In this capture, 32 miners had two shares and 96 had one. Largest-remainder rounding and key order preserve all 312,498,000 distributable sats. The fixture has 128 keys on one host and passes SV2 messages in memory.

[ClaimBoard.ark](ClaimBoard.ark) requires the correct amount, the exact Claims contract, and the initial root in packet 113 of the intent. [arkd copies the intent's non-asset packets into the signed leaf](https://github.com/arkade-os/arkd/blob/v0.9.27/internal/core/application/service.go#L2537-L2569). The executor verifies that the signed leaf includes the root before final boarding authorization. A wrong initial root and a substituted VTXO both failed on the live operator.

[Claims.ark](Claims.ark) spends a single logical VTXO with a checkpoint and an Arkade transaction. The first output is the miner's chosen v1 program. For nonterminal spends, the second output keeps the same contract and exactly the remaining sats. A zero-value Arkade extension and a P2A anchor follow. [Packet inspection and CSFS](https://github.com/arkade-os/compiler/blob/master/docs/language/builtins.md) run in Arkade Script.

### Payout and authorization commitments

```text
leaf       = SHA256(0x01 || miner_xonly32 || amount_LE64)
empty leaf = 32 zero bytes
parent     = SHA256(0x02 || left32 || right32)
round      = SHA256("sv2-claims/v1" || prev_block_display_bytes ||
                    height_LE32 || window_LE32 || parent_share_internal_bytes || finder_xonly32)
epoch      = SHA256("SV2/Arkade/round/v1" || round || initial_root || operator || delegate)
ticket     = BIP340_sign(miner_secret,
              SHA256("SV2/Arkade/claim/v1" || epoch || index_LE32 || leaf || destination_program32))
```

[The fixture signer](src/authorize.ts) signs all tickets before the first redemption. It is separate from [the redeemer](src/redeem.ts), which has only the delegate key. A ticket can be relayed later by anyone with access to the service. In this run, miners chose standard VTXO destinations under their own keys.

The [ordered tree](src/claim-tree.ts) uses 16 levels. Each claim supplies 16 siblings, 512 bytes, ordered from leaf to root. The VM folds the same proof twice, first from the entitled leaf, then from an empty leaf. The first root must match the actual previous transaction's packet; the second must match the new packet. The root must be empty if and only if the balance is exhausted. A missing parent transaction fails closed. The contract refuses a miner payment to the vault script itself.

Because the ticket omits the changing root, a relayer can update a proof without contacting the miner. Clients must pin the verified batch output and then follow output 1 of each accepted claim. The ticket is scoped to the job and funded lineage.

## Tests against the live operator

| Attempt | Observed outcome |
|---|---|
| Redirect a payment or change its amount without miner consent | CSFS failed |
| Miner signs for one extra satoshi | Payout membership failed |
| Miner signs a second output back to the same vault | Script rejected the destination |
| Keep the old root or redirect remaining funds | State or script comparison failed |
| Use an already paid ticket on the new outpoint | Previous-root comparison failed |
| Present an unpaid miner's original proof after the first spend | Previous-root comparison failed |
| Update only that unpaid miner's proof | Same ticket succeeded |
| Pay the last miner | Balance zero and no change output |

## What the scripts enforce

Bitcoin checks the operator and delegate signatures on collaborative spends. Arkade Script evaluates `CHECKSIGFROMSTACK`, payout membership, destination, and state-packet transitions. A miner with a ticket does not get a separate Bitcoin withdrawal right from the shared balance until a claim has paid their own VTXO. The delayed rescue leaf aggregates every original miner, including miners already paid; H+180 applies to the coinbase output, and the shared VTXO recovery uses five blocks from unroll in this lab. The all-owner rescue leaf was not exercised. The shared balance renewal path is described by the packet-preservation rules and is not implemented in this prototype.

## Exit cost and evidence

[The batch](evidence/claims/claims.json) had a 345-vB signed virtual leaf, versus 7,409 vB for the [earlier direct 100-recipient leaf](HUNDRED.md). Claims serialize. Each adds a checkpoint and a signed Arkade transaction. The SDK returns an operator-signed checkpoint and a signed Arkade transaction. The delegate adds its checkpoint signature to the saved recovery package.

- For the **second claimant**, we stopped `arkd`, its signer, and its wallet. Bitcoin Core confirmed the leaf and two checkpoint/Arkade transaction pairs, 4,964 vB in five ancestors. Five fee-paying children used 15,000 sats each from a separate regtest wallet. The miner's own CSV exit failed early, then confirmed after five blocks for 1,952,113 sats net of its 1,000-sat fee. [Withdrawal evidence](evidence/claims/claim-exit.json).
- For the **128th claimant**, we finalized and checked all 257 ancestors offline. Their individual virtual sizes sum to 295,981 vB before sponsorship, the batch transaction, and the miner's spend. We did not broadcast that entire chain.
- The [signed redemptions](evidence/claims/redemptions.json) and [fixture tickets](evidence/claims/tickets.json) are replayable. [The public audit](src/claim-audit.ts) reconstructs the chain and amounts. [The Go verifier](vm/claims.go) checks authenticated outpoints, signatures, and Arkade execution for every transition.

The 16-level tree allows 65,536 positions in principle. Only 128 distinct miners were tested end to end. A separate tree-only test exercises 1,001 leaves. The proof, expiry, fee, data availability, and contention constraints remain.

**Next experiment.** Keep one coinbase output. Partition the ordered payout list into independently spendable ranges, each with a separate root, exact balance, and a maximum number of claims before a mandatory update. Require the initial contract to verify every range. This adds a bounded number of boarding outputs and limits contention and exit history. It still needs a recovery model for unpaid miners and a way to preserve each root across updates.

## Reproduce

Requirements: Node 24+, npm, and Go 1.27.4. The compiled contracts are included. The captured regtest used Bitcoin Core 31.0, `arkd` v0.9.27, Arkade SDK 0.5.22, and `arkadec` 0.2.0.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
node src/replay.ts evidence/claims
```

For a new isolated regtest, run `npm run claims` and pass the printed `run/offline-...` directory to `node src/replay.ts`. The driver starts a local project, mines the window, boards, signs the fixture tickets, redeems them, checks the VM, and exercises a withdrawal after shutting down the Arkade operator. All keys are disposable.
