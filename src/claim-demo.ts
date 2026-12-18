import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { ContractEngine } from './contracts.ts';
import { authorize } from './authorize.ts';
import { claimAudit } from './claim-audit.ts';
import { LABELS, mine } from './many.ts';
import { publish } from './manyexit.ts';
import { Lab } from './offline.ts';
import { buildVm } from './regtest.ts';
import { redeem } from './redeem.ts';
import { create, stack } from './stack.ts';
import { ROOT, check, isMain, readJson, saveJson } from './util.ts';
import type { AnyRecord } from './util.ts';

export function exitSecond(lab: any): void {
  buildVm();
  const audit = claimAudit(lab.folder);
  const record = readJson<AnyRecord>(join(lab.folder, 'claims.json'));
  const member = record.params.members[audit.selected];
  const more = readJson<Record<string, string>>(join(ROOT, 'more-miners.json'));
  const labels = { ...LABELS, ...Object.fromEntries(Object.entries(more).map(([l, k]) => [k, l])) };
  lab.disconnect();
  const branch: AnyRecord[] = [];
  for (const ancestor of audit.branch) {
    const tx = lab.rpc('decoderawtransaction', ancestor.raw);
    check(tx.txid === ancestor.txid, 'unexpected ancestor');
    branch.push(publish(lab, tx, ancestor.raw));
    console.log('Published', branch.length, tx.txid, tx.vsize, 'vB');
  }
  const leaf = branch[branch.length - 1].treeTxid;
  const status = lab.rpc('gettxout', leaf, 0);
  check(Math.round(status.value * 100_000_000) === member.amount && status.confirmations === 1, 'wrong payment');
  const owner = new ContractEngine(labels[member.key]);
  let payout: AnyRecord;
  let test: AnyRecord;
  try {
    payout = owner.call('recover', {
      operator: record.params.operator, txid: leaf, vout: 0, value: member.amount,
      script: status.scriptPubKey.hex,
    });
    test = lab.rpc('testmempoolaccept', [payout.raw])[0];
    check(test['reject-reason'] === 'non-BIP68-final', 'expected immature miner exit');
  } finally {
    owner.close();
  }
  lab.rpc('-generate', 4);
  check(lab.rpc('sendrawtransaction', payout.raw) === payout.txid, 'wrong withdrawal');
  const block = lab.rpc('-generate', 1).blocks[0];
  const final = lab.rpc('gettxout', payout.txid, 0);
  check(final.confirmations === 1 &&
    Math.round(final.value * 100_000_000) === member.amount - 1000 &&
    final.scriptPubKey.hex === payout.script, 'withdrawal unavailable');
  saveJson(join(lab.folder, 'claim-exit.json'), {
    branch, payout, early: test['reject-reason'], confirmedIn: block,
  });
  console.log('Second claimant withdrew with the operator offline', payout.txid);
}

export async function runClaims(folder: string, count = 128): Promise<Lab> {
  const lab = await Lab.open(folder);
  await lab.advance(300);
  const more = Object.values(readJson<Record<string, string>>(join(ROOT, 'more-miners.json')));
  const keys = [...Object.keys(LABELS), ...more];
  check(3 <= count && count <= keys.length, 'demo needs between 3 and 128 fixture signers');
  const record = mine(lab, folder, 'claims', keys.slice(0, count), count + Math.max(1, Math.floor(count / 4)));
  saveJson(join(lab.folder, 'claims-winning.json'), record);
  await lab.settle(record);
  const tickets = authorize(readJson(join(lab.folder, 'claims.json')), 1);
  saveJson(join(lab.folder, 'tickets.json'), tickets);
  const order = [1, 0];
  for (let i = count - 1; i > 1; i--) order.push(i);
  await redeem(lab.folder, lab.url, order);
  exitSecond(lab);
  return lab;
}

if (isMain(import.meta.url)) {
  if (process.argv[2]) {
    await runClaims(resolve(process.argv[2]));
  } else {
    const folder = await create();
    try {
      stack(folder, 'start');
      await runClaims(folder);
    } finally {
      stack(folder, 'stop');
    }
  }
}
