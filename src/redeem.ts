import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { base64, hex } from '@scure/base';
import { schnorr } from '@noble/curves/secp256k1.js';
import { Transaction } from '@scure/btc-signer';
import {
  arkade, networks, RestOperatorProvider, RestIndexerProvider, SeedIdentity, UnknownPacket,
} from '@arkade-os/sdk';
import { claimContract, claimProgram, message, packetType, rootFrom } from './claim-contract.ts';
import { isMain, readJson } from './util.ts';
import type { AnyRecord } from './util.ts';

export async function redeem(folder: string, url: string, orderInput: number[] | string): Promise<void> {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const read = (file: string) => readJson<AnyRecord>(join(folder, file));
  const record = read('claims.json');
  const tickets = read('tickets.json');
  const { params, coin, batch } = record;
  const members = params.members;
  const operator = new RestOperatorProvider(url);
  const indexer = new RestIndexerProvider(url);
  const identity = new SeedIdentity(new Uint8Array(64).fill(42), { isMainnet: false });
  assert.equal((await operator.getInfo()).network, 'regtest');
  const sdk = await arkade.Arkade.connect({ arkade: operator, indexer, identity, network: networks.regtest });
  const { args, payouts, data } = claimContract(params);
  assert.deepEqual(data, coin);
  const contract: any = sdk.contract(claimProgram, args);
  assert.equal(hex.encode(contract.pkScript), coin.outputs[0].script);
  assert.equal(hex.encode(await identity.xOnlyPublicKey()), params.delegate);
  const order = typeof orderInput === 'string' ? JSON.parse(orderInput) : orderInput;
  assert(order.length >= 2 && order.length <= members.length && new Set(order).size === order.length);
  let state: any = payouts;
  let parent = Transaction.fromRaw(hex.decode(batch.saved[0].raw), { allowUnknownOutputs: true });
  let vout = record.vtxos[0].vout;
  assert.equal(parent.id, record.vtxos[0].txid);
  const steps: AnyRecord[] = [];
  const refused: AnyRecord[] = [];
  const proof = (tree: any, i: number) => hex.encode(Buffer.concat(tree.proof(i)));
  const submit = async ({ index, branch, root, dest, sig, changeScript, amount }: AnyRecord): Promise<any> => {
    const prev = parent.getOutput(vout);
    const src = {
      txid: parent.id, vout, value: Number(prev.amount), script: hex.encode(prev.script!),
      sourceTx: parent.unsignedTx,
    };
    const m = members[index];
    const outputs: AnyRecord[] = [
      { script: hex.decode('5120' + dest), amount: BigInt(amount ?? m.amount) },
    ];
    const change = prev.amount! - outputs[0]!.amount;
    if (change) outputs.push({ script: changeScript ?? contract.pkScript, amount: change });
    const witness = [
      BigInt(index), hex.decode(m.key), BigInt(amount ?? m.amount), hex.decode(branch), hex.decode(sig),
    ];
    return contract.functions.claim({ arkadeScript: witness }).from(src).withPacket(
      new UnknownPacket(packetType, hex.decode(root) as any),
    ).to(outputs).send();
  };
  const negative = async (name: string, bad: AnyRecord): Promise<void> => {
    try {
      await submit(bad);
    } catch (e: any) {
      console.error(name, e.message.slice(0, 320));
      assert.match(e.message, /failed to execute arkade script|arkade script execution failed/i);
      refused.push({ name, step: steps.length, reason: e.message.slice(0, 500) });
      return;
    }
    throw new Error('accepted invalid claim: ' + name);
  };
  const checkCoin = async (txid: string, index: number): Promise<void> => {
    const o = parent.getOutput(index);
    for (let i = 0; i < 50; i++) {
      const { vtxos } = await indexer.getVtxos({
        scripts: [hex.encode(o.script!)], spendableOnly: true,
      });
      const v = (vtxos as AnyRecord[]).find(v => v.txid === txid && v.vout === index &&
        v.value === Number(o.amount));
      if (v && !v.isSpent && !v.isUnrolled) return;
      await sleep(120);
    }
    throw new Error('output missing in indexer: ' + txid + ':' + index);
  };
  let initial: AnyRecord | undefined;
  for (const index of order as number[]) {
    const t = tickets[index];
    assert.equal(t.index, index);
    assert(schnorr.verify(hex.decode(t.sig), message(coin.epoch, index, members[index], t.dest),
      hex.decode(members[index].key)));
    const old = hex.encode(state.root);
    assert.equal(rootFrom(parent), old);
    const next = state.remove(index);
    const valid: AnyRecord = { ...t, branch: proof(state, index), root: hex.encode(next.root) };
    if (!steps.length) {
      initial = valid;
      await negative('redirect payment', { ...valid, dest: tickets[order[1]!].dest });
      await negative('retain old root', { ...valid, root: old });
      await negative('redirect remaining balance', {
        ...valid, changeScript: hex.decode('5120' + params.delegate),
      });
      await negative('change amount', { ...valid, amount: members[index].amount - 1 });
      if (t.toVault) {
        await negative('signed second vault', {
          ...valid, dest: coin.outputs[0].script.slice(4), sig: t.toVault,
        });
        await negative('signed excess claim', {
          ...valid, amount: members[index].amount + 1, sig: t.inflated,
        });
      }
    } else if (steps.length === 1) {
      await negative('replay on successor', initial!);
      await negative('stale proof, valid authorization', { ...valid, branch: proof(payouts, index) });
    }
    const res = await submit(valid);
    const tx = Transaction.fromPSBT(base64.decode(res.signedArkTx), { allowUnknownOutputs: true });
    assert.equal(res.signedCheckpointTxs.length, 1);
    const cp = Transaction.fromPSBT(base64.decode(res.signedCheckpointTxs[0]), {
      allowUnknownOutputs: true,
    });
    assert.equal(hex.encode(cp.getInput(0).txid!), parent.id);
    assert.equal(cp.getInput(0).index, vout);
    assert.equal(hex.encode(tx.getInput(0).txid!), cp.id);
    const complete = await identity.sign(cp, [0]);
    const step = {
      index, txid: tx.id, root: valid.root, arkPsbt: res.signedArkTx,
      checkpointPsbt: base64.encode(complete.toPSBT()),
    };
    steps.push(step);
    writeFileSync(join(folder, 'redemptions.json'), JSON.stringify({ order, refused, steps }));
    assert.equal(rootFrom(tx), valid.root);
    assert.equal(tx.id, res.txid);
    assert.equal(hex.encode(tx.getOutput(0).script!), '5120' + t.dest);
    assert.equal(tx.getOutput(0).amount, BigInt(members[index].amount));
    const remain = parent.getOutput(vout).amount! - tx.getOutput(0).amount!;
    parent = tx;
    await checkCoin(tx.id, 0);
    assert.equal(tx.outputsLength, remain ? 4 : 3);
    if (remain) {
      vout = 1;
      assert.equal(hex.encode(tx.getOutput(1).script!), coin.outputs[0].script);
      assert.equal(tx.getOutput(1).amount, remain);
      await checkCoin(tx.id, 1);
    }
    state = next;
    console.log('paid', index, members[index].amount, 'remaining', remain.toString(), tx.id);
  }
}

if (isMain(import.meta.url)) {
  await redeem(process.argv[2]!, process.argv[3]!, process.argv[4]!);
}
