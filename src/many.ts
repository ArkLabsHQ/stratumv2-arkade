import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { ContractEngine } from './contracts.ts';
import { Lab } from './offline.ts';
import { BLOCK_TARGET, MANY_WINDOW, Peer, claimRound } from './pool.ts';
import { recover } from './manyexit.ts';
import { create, stack } from './stack.ts';
import {
  ROOT, check, display, hash256, isMain, readJson, saveJson, uint32LE,
} from './util.ts';
import type { AnyRecord } from './util.ts';

export const LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(readJson<Record<string, string>>(join(ROOT, 'miners.json')))
    .map(([label, key]) => [key, label]),
);

export function mine(
  lab: any, folder: string, mode = 'many', payees?: string[],
  window = MANY_WINDOW,
): AnyRecord {
  check(Object.keys(LABELS).length === 100, 'expected 100 distinct payout keys');
  const info = lab.info;
  const keys = payees ?? Object.keys(LABELS);
  const log: AnyRecord[] = [];
  check(1 <= keys.length && keys.length <= window, 'wrong number of payees');
  const sdk = new ContractEngine();
  const peer = new Peer(sdk, info.operator, mode, info.delegate, window);
  for (let i = 0; i < window + 50; i++) {
    const t = lab.rpc('getblocktemplate', { rules: ['segwit'] });
    sdk.key = keys[i % keys.length]!;
    const plan = peer.plan(t, sdk.key!);
    const offer = plan.offer;
    check(plan.coins.length === 1, 'expected a single spendable coinbase output');
    const share = peer.work(t, offer, [], uint32LE(i + 1));
    const work = peer.accept(t, share);
    const won = work.value <= BLOCK_TARGET;
    const txid = display(hash256(work.coinbase));
    log.push({
      parent: display(offer.parent), miner: offer.miner,
      job: Buffer.from(offer.job).toString('hex'), prev: Buffer.from(offer.prev).toString('hex'),
      submit: Buffer.from(share.submit).toString('hex'),
      header: Buffer.from(work.header).toString('hex'), template: t, block: won, txid,
    });
    if (i % 10 === 0 || i + 1 >= window) {
      console.log(i + 1, 'shares', plan.groups[0]!.length, 'miners, height', t.height);
    }
    if (!won) continue;
    check(!lab.rpc('submitblock', Buffer.from(work.block(t)).toString('hex')), 'block refused');
    check(lab.rpc('getbestblockhash') === display(work.digest), 'unexpected best block');
    if (i + 1 < window) continue;
    check(plan.groups[0]!.length === keys.length, 'missing miner');
    const params: AnyRecord = {
      operator: info.operator, mode, delegate: info.delegate, members: plan.groups[0],
    };
    if (mode === 'claims') params.round = claimRound(t, offer.parent, offer.miner, window);
    return {
      mode, info, shares: log, txid, height: t.height, window: plan.window,
      coin: plan.coins[0], blockhash: display(work.digest), params,
    };
  }
  throw new Error('no winner in lab');
}

export async function runMany(folder: string): Promise<void> {
  const lab = await Lab.open(folder);
  await lab.advance(300);
  const record = mine(lab, lab.folder);
  saveJson(join(lab.folder, 'many-winning.json'), record);
  await lab.settle(record);
  lab.disconnect();
  recover(lab, record, record.params.members.map((m: AnyRecord) => LABELS[m.key]!));
}

if (isMain(import.meta.url)) {
  if (process.argv[2]) {
    await runMany(resolve(process.argv[2]));
  } else {
    const folder = await create();
    try {
      stack(folder, 'start');
      await runMany(folder);
    } finally {
      stack(folder, 'stop');
    }
  }
}
