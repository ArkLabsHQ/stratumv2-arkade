import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { schnorr } from '@noble/curves/secp256k1.js';
import { hex } from '@scure/base';
import { Transaction, TaprootControlBlock, p2tr } from '@scure/btc-signer';
import { arkade } from '@arkade-os/sdk';
import { contract } from './contracts.ts';
import { isMain } from './util.ts';
import type { AnyRecord } from './util.ts';

export function auditRecord(r: AnyRecord, recovery?: AnyRecord): void {
  const decode = (raw: string) => Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true });
  const { data: coin, board, targets } = contract(r.params);
  assert.deepEqual(coin, r.coin);
  const tx = decode(r.commitmentHex);
  assert.equal(tx.id, r.batch.commitment);
  assert.equal(tx.inputsLength, r.prevTransactions.length);
  const prevouts = r.prevTransactions.map((raw: string, i: number) => {
    const parent = decode(raw);
    const input = tx.getInput(i);
    assert.equal(parent.id, hex.encode(input.txid!));
    return parent.getOutput(input.index!);
  });
  const vin = prevouts.findIndex((_o: any, i: number) => hex.encode(tx.getInput(i).txid!) === r.txid);
  assert(vin >= 0);
  const input = tx.getInput(vin);
  assert.equal(input.index, 0);
  assert.equal(hex.encode(prevouts[vin].script!), coin.coin);
  assert.equal(prevouts[vin].amount, BigInt(coin.amount));
  const witness = input.finalScriptWitness!;
  assert.deepEqual(witness.map(b => hex.encode(b)), r.witness);
  assert.deepEqual(r.witness.slice(-2), [coin.leaf, coin.control]);
  const op = arkade.computeArkadeScriptPublicKey(hex.decode(coin.operator), board.arkadeScript);
  const signers = r.mode === 'delegated' ? [op] : [op, hex.decode(r.params.delegate)];
  assert.equal(witness.length, signers.length + 2);
  const digest = tx.preimageWitnessV1(
    vin, prevouts.map((o: any) => o.script), 0, prevouts.map((o: any) => o.amount),
    -1, board.leafScript,
  );
  for (let i = 0; i < signers.length; i++) {
    assert(schnorr.verify(witness[i]!, digest, signers[i]!));
  }
  const node = r.batch.saved[0];
  assert.equal(r.batch.saved.length, 1);
  const leaf = decode(node.raw);
  assert.equal(leaf.id, node.txid);
  assert.equal(leaf.inputsLength, 1);
  const rootInput = leaf.getInput(0);
  assert.equal(hex.encode(rootInput.txid!), tx.id);
  const root = tx.getOutput(rootInput.index!);
  const [sig] = rootInput.finalScriptWitness!;
  const hash = leaf.preimageWitnessV1(0, [root.script!], sig![64] ?? 0, [root.amount!]);
  assert(schnorr.verify(sig!.slice(0, 64), hash, root.script!.slice(2)));
  assert.equal(r.vtxos.length, r.mode === 'claims' ? 1 : 2);
  assert.equal(new Set(r.vtxos.map((v: AnyRecord) => v.vout)).size, r.vtxos.length);
  for (let i = 0; i < r.vtxos.length; i++) {
    const v = r.vtxos[i];
    const o = leaf.getOutput(v.vout);
    assert.equal(v.txid, leaf.id);
    assert.equal(hex.encode(o.script!), v.script);
    assert.equal(o.amount, BigInt(v.value));
    assert.deepEqual({ script: v.script, amount: v.value }, coin.outputs[i]);
    if (!recovery) continue;
    assert.equal(recovery.treeTxid, leaf.id);
    const payout = recovery.payouts[i];
    const exit = decode(payout.raw);
    assert.equal(exit.id, payout.txid);
    assert.equal(exit.inputsLength, 1);
    assert.equal(exit.outputsLength, 1);
    const own = exit.getInput(0);
    assert.equal(own.sequence, 5);
    assert.equal(hex.encode(own.txid!), leaf.id);
    assert.equal(own.index, v.vout);
    const [control, versioned] = targets[i].exit();
    const script = versioned.slice(0, -1);
    assert.equal(own.finalScriptWitness!.length, 3);
    assert.deepEqual(own.finalScriptWitness![2], TaprootControlBlock.encode(control));
    assert.deepEqual(own.finalScriptWitness![1], script);
    const key = hex.decode(r.params.members[i].key);
    const spend = exit.preimageWitnessV1(0, [o.script!], 0, [o.amount!], -1, script);
    assert(schnorr.verify(own.finalScriptWitness![0]!, spend, key));
    assert.deepEqual(exit.getOutput(0).script, p2tr(key).script);
    assert.equal(exit.getOutput(0).amount, o.amount! - 1000n);
  }
  console.log(r.mode, signers.length, 'verified boarding signatures, signed tree,', r.vtxos.length,
    'VTXO(s)', recovery ? 'and both miner exits' : '');
}

if (isMain(import.meta.url)) {
  const { record, recovery } = JSON.parse(readFileSync(0, 'utf8'));
  auditRecord(record, recovery);
}
