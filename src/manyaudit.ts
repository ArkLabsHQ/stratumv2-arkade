import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { schnorr } from '@noble/curves/secp256k1.js';
import { hex } from '@scure/base';
import { Transaction, TaprootControlBlock, p2tr } from '@scure/btc-signer';
import { arkade } from '@arkade-os/sdk';
import { contract } from './contracts.ts';
import { isMain } from './util.ts';
import type { AnyRecord } from './util.ts';

export function manyAudit(r: AnyRecord, recovery?: AnyRecord): void {
  const decode = (raw: string) => Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true });
  const outpoint = (input: any) => hex.encode(input.txid!) + ':' + input.index;
  const { members, delegate, operator } = r.params;
  assert.equal(r.mode, 'many');
  assert.equal(r.params.mode, r.mode);
  assert.equal(operator, r.info.operator);
  assert.equal(delegate, r.info.delegate);
  assert.equal(new Set(members.map((m: AnyRecord) => m.key)).size, members.length);
  const { data: coin, board, targets } = contract(r.params);
  assert.deepEqual(coin, r.coin);
  assert.equal(coin.outputs.length, members.length);
  const batch = decode(r.commitmentHex);
  assert.equal(batch.id, r.batch.commitment);
  assert.equal(batch.inputsLength, r.prevTransactions.length);
  const parents = r.prevTransactions.map(decode);
  const inputs = parents.map((parent: any, i: number) => {
    const input = batch.getInput(i);
    assert.equal(parent.id, hex.encode(input.txid!));
    return parent.getOutput(input.index);
  });
  const vin = parents.findIndex((p: any) => p.id === r.txid);
  assert(vin >= 0, 'batch does not spend the winning coinbase');
  const funding = parents[vin];
  assert.equal(funding.inputsLength, 1);
  assert.equal(outpoint(funding.getInput(0)), '00'.repeat(32) + ':4294967295');
  assert.equal(funding.outputsLength, 2);
  assert.match(hex.encode(funding.getOutput(1).script!), /^6a24aa21a9ed[0-9a-f]{64}$/);
  assert.equal(funding.getOutput(1).amount, 0n);
  assert.equal(batch.getInput(vin).index, 0);
  assert.equal(hex.encode(inputs[vin].script!), coin.coin);
  assert.equal(inputs[vin].amount, BigInt(coin.amount));
  const witness = batch.getInput(vin).finalScriptWitness!;
  assert.equal(witness.length, 4);
  assert.deepEqual(witness.map(b => hex.encode(b)), r.witness);
  assert.deepEqual(r.witness.slice(-2), [coin.leaf, coin.control]);
  const op = arkade.computeArkadeScriptPublicKey(hex.decode(operator), board.arkadeScript);
  const digest = batch.preimageWitnessV1(
    vin, inputs.map((o: any) => o.script), 0, inputs.map((o: any) => o.amount),
    -1, board.leafScript,
  );
  assert(schnorr.verify(witness[0]!, digest, op), 'operator signature');
  assert(schnorr.verify(witness[1]!, digest, hex.decode(delegate)), 'delegate signature');
  const nodes = new Map<string, any>();
  for (const { txid, raw } of r.batch.saved) {
    const tx = decode(raw);
    assert.equal(tx.id, txid);
    assert(txid !== batch.id && !nodes.has(txid), 'duplicate tree node');
    assert.equal(tx.inputsLength, 1);
    nodes.set(txid, tx);
  }
  const paths = new Map<string, string[]>([[batch.id, []]]);
  const spent = new Set<string>();
  const pending = new Set<string>();
  function verifyPath(id: string): string[] {
    if (paths.has(id)) return paths.get(id)!;
    assert(nodes.has(id) && !pending.has(id), 'broken tree ancestry');
    pending.add(id);
    const tx = nodes.get(id);
    const input = tx.getInput(0);
    const parent = hex.encode(input.txid!);
    const path = [...verifyPath(parent), id];
    assert(!spent.has(outpoint(input)), 'conflicting tree spends');
    spent.add(outpoint(input));
    const prev = (parent === batch.id ? batch : nodes.get(parent)).getOutput(input.index);
    assert.match(hex.encode(prev.script!), /^5120[0-9a-f]{64}$/);
    assert.equal(input.finalScriptWitness!.length, 1);
    const [sig] = input.finalScriptWitness!;
    assert(sig && (sig.length === 64 || (sig.length === 65 && sig[64] === 1)), 'tree sighash');
    const hash = tx.preimageWitnessV1(0, [prev.script], sig[64] ?? 0, [prev.amount]);
    assert(schnorr.verify(sig.slice(0, 64), hash, prev.script!.slice(2)), 'tree signature');
    let total = 0n;
    for (let i = 0; i < tx.outputsLength; ++i) total += tx.getOutput(i).amount!;
    assert.equal(total, prev.amount, 'unexpected tree fee or value creation');
    pending.delete(id);
    paths.set(id, path);
    return path;
  }
  for (const id of nodes.keys()) verifyPath(id);
  const indexed = new Map<string, number>();
  let sats = 0n;
  assert.equal(r.vtxos.length, members.length);
  for (let i = 0; i < r.vtxos.length; i++) {
    const v = r.vtxos[i];
    assert(nodes.has(v.txid), 'VTXO missing from signed tree');
    const ref = v.txid + ':' + v.vout;
    assert(!indexed.has(ref) && !spent.has(ref), 'duplicate or spent VTXO');
    const o = nodes.get(v.txid).getOutput(v.vout);
    assert.equal(hex.encode(o.script!), v.script);
    assert.equal(o.amount, BigInt(v.value));
    assert.deepEqual({ script: v.script, amount: v.value }, coin.outputs[i]);
    assert.equal(v.value, members[i].amount);
    assert.equal(v.script, hex.encode(targets[i].pkScript));
    indexed.set(ref, i);
    sats += o.amount!;
  }
  assert.equal(sats + BigInt(r.batch.minimum), inputs[vin].amount);
  const returned = new Set<number>();
  if (recovery) {
    assert.equal(recovery.mode, r.mode);
    assert(recovery.payouts.length > 0);
    const published = new Set<string>();
    for (const step of recovery.steps) {
      const tx = nodes.get(step.treeTxid);
      assert(tx && !published.has(tx.id), 'unexpected unroll');
      assert.equal(step.raw, tx.hex);
      assert.equal(step.package, 'success');
      assert(paths.get(tx.id)!.slice(0, -1).every(id => published.has(id)), 'unroll order');
      const sponsor = decode(step.sponsor);
      const anchor = tx.outputsLength - 1;
      assert.equal(hex.encode(tx.getOutput(anchor).script!), '51024e73');
      assert.equal(outpoint(sponsor.getInput(0)), tx.id + ':' + anchor);
      published.add(tx.id);
    }
    for (const payout of recovery.payouts) {
      const tx = decode(payout.raw);
      assert.equal(tx.id, payout.txid);
      assert.equal(tx.inputsLength, 1);
      assert.equal(tx.outputsLength, 1);
      const input = tx.getInput(0);
      const i = indexed.get(outpoint(input));
      assert(i !== undefined && !returned.has(i), 'unexpected miner withdrawal');
      const v = r.vtxos[i];
      assert.equal(i, payout.index);
      assert.equal(payout.key, members[i].key);
      assert.equal(payout.earlyReject, 'non-BIP68-final');
      assert.deepEqual(payout.path, paths.get(v.txid));
      assert(published.has(v.txid), 'withdrawal without unroll');
      assert.equal(tx.version, 2);
      assert.equal(input.sequence, 5);
      const [control, versioned] = targets[i].exit();
      const script = versioned.slice(0, -1);
      assert.equal(input.finalScriptWitness!.length, 3);
      assert.deepEqual(input.finalScriptWitness![2], TaprootControlBlock.encode(control));
      assert.deepEqual(input.finalScriptWitness![1], script);
      const key = hex.decode(members[i].key);
      const hash = tx.preimageWitnessV1(0, [hex.decode(v.script)], 0, [BigInt(v.value)], -1, script);
      assert(schnorr.verify(input.finalScriptWitness![0]!, hash, key), 'miner signature');
      const output = tx.getOutput(0);
      assert.deepEqual(output.script, p2tr(key).script);
      assert.equal(hex.encode(output.script!), payout.script);
      assert.equal(output.amount, BigInt(v.value) - 1000n);
      assert.equal(output.amount, BigInt(payout.amount));
      returned.add(i);
    }
  }
  const depths = r.vtxos.map((v: AnyRecord) => paths.get(v.txid)!.length);
  console.log('Verified 2 boarding signatures, signed tree transaction count', nodes.size,
    indexed.size, 'VTXOs totaling', sats.toString(), 'sats, depths',
    Math.min(...depths), 'to', Math.max(...depths), 'and', returned.size, 'miner withdrawals');
}

if (isMain(import.meta.url)) {
  const { record, recovery } = JSON.parse(readFileSync(0, 'utf8'));
  manyAudit(record, recovery);
}
