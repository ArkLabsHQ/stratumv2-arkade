import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { base64, hex } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { Extension } from '@arkade-os/sdk';
import { ReceiptSigner } from './receipts.ts';
import { VM, buildVm } from './regtest.ts';
import { reservePlan } from './reserve.ts';
import { KEYS, checkWork } from './sri-round.ts';
import { APP_REV } from './sri-runtime.ts';
import { corroborateReserve } from './sri-verify.ts';
import { isMain, readJson, type AnyRecord } from './util.ts';

const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt), { allowUnknownOutputs: true });

export function auditReserve(s: AnyRecord, expectedRoot?: string): AnyRecord[] {
  assert.equal(s.revision, APP_REV);
  assert.match(s.seed, /^[0-9a-f]{64}$/);
  assert.match(s.poolScript, /^5120[0-9a-f]{64}$/);
  assert.equal(s.scoring.length, 2);
  assert.equal(s.claims.length, 2);
  assert.equal(s.before.tip, s.template.previousblockhash);
  assert.deepEqual(s.before.mempool.txids, []);
  assert(Number.isSafeInteger(s.before.mempool.mempool_sequence));
  assert.deepEqual(s.after, s.before, 'Bitcoin state changed');
  assert.equal(s.refusals.length, 4);
  assert.deepEqual(new Set(s.refusals.map((r: AnyRecord) => r.name)),
    new Set(['invalid work', 'redirected payout', 'changed beneficiary', 'replayed share']));
  for (const r of s.refusals) assert.match(r.reason, /failed to execute arkade script|arkade script execution failed/i);

  const address = new ReceiptSigner().addressForCoin(s.poolScript);
  const prefixes = s.scoring.map((row: AnyRecord, i: number) => {
    assert.equal(row.key, KEYS[i]);
    const work = checkWork(row, s.template, { coin: s.poolScript }, address, s.seed, i, 1);
    assert.equal(row.solution.ntime, row.job.notify[7]);
    return hex.decode(work.header).slice(0, 76);
  });
  const { tree, tickets, root } = reservePlan(s.info, prefixes);
  if (expectedRoot !== undefined) assert.equal(expectedRoot, hex.encode(root));
  const requests: AnyRecord[] = [];
  let parent = decode(s.funding.psbt);
  let vout = s.funding.vout;
  assert.equal(parent.id, s.funding.txid);
  assert(Number.isSafeInteger(vout) && vout >= 0);
  assert.equal(parent.getOutput(vout).amount, 20_000n);
  assert.deepEqual(parent.getOutput(vout).script, tree.pkScript);

  for (const { slot, miner } of tickets) {
    const { arkPsbt, checkpointPsbt, txid } = s.claims[slot];
    const cp = decode(checkpointPsbt);
    const tx = decode(arkPsbt);
    assert.equal(txid, tx.id);
    assert.equal(cp.inputsLength, 1);
    assert.equal(tx.inputsLength, 1);
    assert.equal(hex.encode(cp.getInput(0).txid!), parent.id);
    assert.equal(cp.getInput(0).index, vout);
    assert.equal(hex.encode(tx.getInput(0).txid!), cp.id);
    assert.equal(tx.getInput(0).index, 0);
    assert.equal(tx.outputsLength, 4);
    assert.deepEqual(tx.getOutput(0).script, miner.pkScript);
    assert.equal(tx.getOutput(0).amount, 1_000n);
    assert.deepEqual(tx.getOutput(1).script, tree.pkScript);
    assert.equal(tx.getOutput(1).amount, parent.getOutput(vout).amount! - 1_000n);
    const packet = Extension.fromTx(tx).getPacketByType(114);
    assert(packet);
    assert.equal(hex.encode(packet.serialize()), slot === 0 ? '010001000000' : '010102000000');
    requests.push({
      arkPsbt, checkpointPsbt, prevRaw: hex.encode(parent.unsignedTx), prevVout: vout,
      operator: s.info.operator, requireSignatures: true, reserve: true,
      header: s.scoring[slot].work.header, miner: hex.encode(miner.tweakedPublicKey), slot,
    });
    parent = tx;
    vout = 1;
  }
  return requests;
}

export function verifyReserve(s: AnyRecord): void {
  const requests = auditReserve(s);
  buildVm();
  const result = spawnSync(VM, ['ledger'], {
    input: requests.map(r => JSON.stringify(r)).join('\n') + '\n', encoding: 'utf8',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(replies.length, 2);
  replies.forEach((reply, i) => {
    assert(reply.accepted && reply.signaturesVerified, JSON.stringify(reply));
    assert.equal(reply.txid, s.claims[i].txid);
    assert.equal(reply.checkpointTxid, decode(s.claims[i].checkpointPsbt).id);
  });
  console.log('Verified two signed reserve payouts of 1,000 sats each, 18,000 sats remaining and no Bitcoin transactions.');
}

if (isMain(import.meta.url)) {
  const file = resolve(process.argv[2]!);
  const record = readJson(file);
  corroborateReserve(dirname(file), record);
  verifyReserve(record);
}
