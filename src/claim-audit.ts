import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { base64, hex } from '@scure/base';
import { schnorr } from '@noble/curves/secp256k1.js';
import { Transaction, TaprootControlBlock, p2tr } from '@scure/btc-signer';
import { DefaultVtxo } from '@arkade-os/sdk';
import { claimContract, message, rootFrom } from './claim-contract.ts';
import { isMain, readJson } from './util.ts';
import type { AnyRecord } from './util.ts';

export function claimAudit(dir: string): AnyRecord {
  const read = (file: string) => readJson<AnyRecord>(join(dir, file));
  const r = read('claims.json');
  const { steps, order } = read('redemptions.json');
  const tickets = read('tickets.json');
  const { data, payouts } = claimContract(r.params);
  assert.deepEqual(data, r.coin);
  const { members, operator } = r.params;
  assert.equal(steps.length, members.length);
  assert.equal(tickets.length, members.length);
  assert.deepEqual(order, steps.map((s: AnyRecord) => s.index));
  const decode = (raw: string) => Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true });
  const psbt = (str: string) => Transaction.fromPSBT(base64.decode(str), { allowUnknownOutputs: true });
  let state = payouts;
  let parent = decode(r.batch.saved[0].raw);
  let prevVout = r.vtxos[0].vout;
  assert.equal(parent.id, r.vtxos[0].txid);
  assert.equal(parent.getOutput(prevVout).amount, BigInt(data.amount - 2000));
  assert.equal(hex.encode(parent.getOutput(prevVout).script!), data.outputs[0].script);
  let totalVb = parent.vsize;
  const leafVb = totalVb;
  const requests: AnyRecord[] = [];
  const chain: AnyRecord[] = [{ raw: parent.hex, txid: parent.id }];
  const payoutsByTx = new Map<string, AnyRecord>();
  for (const [offset, s] of steps.entries()) {
    const { index, arkPsbt, checkpointPsbt } = s;
    const m = members[index], t = tickets[index];
    assert.equal(t.index, index);
    assert(schnorr.verify(hex.decode(t.sig), message(data.epoch, index, m, t.dest), hex.decode(m.key)));
    assert.equal(rootFrom(parent), hex.encode(state.root));
    state = state.remove(index);
    const cp = psbt(checkpointPsbt);
    const tx = psbt(arkPsbt);
    assert.equal(tx.id, s.txid);
    assert.equal(hex.encode(cp.getInput(0).txid!), parent.id);
    assert.equal(cp.getInput(0).index, prevVout);
    assert.equal(hex.encode(tx.getInput(0).txid!), cp.id);
    assert.equal(tx.getInput(0).index, 0);
    assert.equal(rootFrom(tx), hex.encode(state.root));
    assert.equal(rootFrom(tx), s.root);
    assert.equal(hex.encode(tx.getOutput(0).script!), '5120' + t.dest);
    assert.equal(tx.getOutput(0).amount, BigInt(m.amount));
    const remain = parent.getOutput(prevVout).amount! - BigInt(m.amount);
    assert.equal(remain === 0n, offset === members.length - 1);
    assert.equal(tx.outputsLength, remain ? 4 : 3);
    if (remain) {
      assert.equal(hex.encode(tx.getOutput(1).script!), data.outputs[0].script);
      assert.equal(tx.getOutput(1).amount, remain);
    }
    requests.push({
      arkPsbt, checkpointPsbt, operator, prevRaw: parent.hex, prevVout, requireSignatures: true,
    });
    for (const leg of [cp, tx]) {
      leg.finalize();
      totalVb += leg.vsize;
      chain.push({ raw: leg.hex, txid: leg.id });
    }
    payoutsByTx.set(tx.id, { index, tx, m });
    parent = tx;
    prevVout = 1;
  }
  const recoveryPath = join(dir, 'claim-exit.json');
  if (existsSync(recoveryPath)) {
    const { branch, payout } = read('claim-exit.json');
    assert.equal(branch.length, 5);
    for (let i = 0; i < branch.length; i++) {
      const b = branch[i];
      assert.equal(b.treeTxid, chain[i]!.txid);
      assert.equal(b.raw, chain[i]!.raw);
      const anchor = decode(b.sponsor).getInput(0);
      assert.equal(hex.encode(anchor.txid!), b.treeTxid);
      assert.equal(anchor.index, decode(b.raw).outputsLength - 1);
    }
    const exit = decode(payout.raw);
    assert.equal(exit.id, payout.txid);
    assert.equal(exit.inputsLength, 1);
    assert.equal(exit.outputsLength, 1);
    const input = exit.getInput(0);
    assert.equal(hex.encode(input.txid!), branch[branch.length - 1].treeTxid);
    const { tx, m } = payoutsByTx.get(branch[branch.length - 1].treeTxid)!;
    assert.equal(input.index, 0);
    assert.equal(input.sequence, 5);
    const pubKey = hex.decode(m.key);
    const target = new DefaultVtxo.Script({
      pubKey, serverPubKey: hex.decode(operator), csvTimelock: { type: 'blocks', value: 5n },
    });
    const [control, versioned] = target.exit();
    const script = versioned.slice(0, -1);
    assert.deepEqual(input.finalScriptWitness![2], TaprootControlBlock.encode(control));
    assert.deepEqual(input.finalScriptWitness![1], script);
    const prev = tx.getOutput(0);
    assert.deepEqual(prev.script, target.pkScript);
    const hash = exit.preimageWitnessV1(0, [prev.script!], 0, [prev.amount!], -1, script);
    assert(schnorr.verify(input.finalScriptWitness![0]!, hash, pubKey));
    assert.deepEqual(exit.getOutput(0).script, p2tr(pubKey).script);
    assert.equal(exit.getOutput(0).amount, prev.amount! - 1000n);
  }
  return {
    requests, leafVb, totalVb, ancestors: chain.length, branch: chain.slice(0, 5),
    selected: steps[1].index, initialRoot: data.root, terminalRoot: hex.encode(state.root),
  };
}

if (isMain(import.meta.url)) {
  console.log(JSON.stringify(claimAudit(process.argv[2]!)));
}
