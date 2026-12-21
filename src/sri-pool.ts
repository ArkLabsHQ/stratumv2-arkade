import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ContractEngine } from './contracts.ts';
import { Miner, inspect } from './sri-miner.ts';
import { ReceiptSigner } from './receipts.ts';
import { buildVm } from './regtest.ts';
import { Reference, APP_REV } from './sri-runtime.ts';
import {
  KEYS, LEDGER_SCHEMA, NAMES, epoch, extra, identity, plan, receipt, submit,
  verifyRefusals, verifyScores, verifyWinner,
} from './sri-round.ts';
import { scoreLedger } from './sri-direct.ts';
import { randomHex, saveJson } from './util.ts';
import type { AnyRecord } from './util.ts';

type Report = (phase: string, detail: string, data?: AnyRecord) => void;
export type PoolMode = 'ledger' | 'direct' | 'receipts';

export async function connect(sri: Reference, group: string, address: string, count = KEYS.length): Promise<Miner[]> {
  const miners: Miner[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const ident = identity(address, KEYS[i]!);
      const label = `${group}-${i}`;
      const port = sri.startTranslator(label, ident);
      let listening = false;
      for (let attempt = 0; attempt < 25; attempt++) {
        if (sri.logs(label).includes('listening on')) {
          listening = true;
          break;
        }
        await sleep(250);
      }
      assert(listening, `translator ${label} did not start listening`);
      const miner = await Miner.connect(port, `arkade.rig${i + 1}`);
      miners.push(miner);
      console.log(group, NAMES[i], 'received job', miner.job.notify[0], 'on', port);
    }
    return miners;
  } catch (err) {
    for (const miner of miners) miner.close();
    throw err;
  }
}

export async function runRound(
  lab: any, project: string, workloads: number[], report: Report, mode: PoolMode,
): Promise<AnyRecord> {
  const recovery = mode === 'direct';
  const ledger = mode !== 'receipts';
  const sri = new Reference(project, lab.folder);
  const slots = workloads.reduce((sum, n) => sum + n, 0);
  const t = lab.rpc('getblocktemplate', { rules: ['segwit'] });
  const builder = new ContractEngine();
  const verifier = new ContractEngine();
  const signer = new ReceiptSigner(!ledger);
  let ledgerView: AnyRecord | undefined;
  try {
    const salt = ledger ? randomHex(32) : signer.key!;
    const seed = epoch(t, lab.info, salt, slots);
    const initial = plan(builder, t, lab.info, seed, KEYS);
    const address = signer.addressForCoin(initial.coin.coin);
    const snapshot: AnyRecord = {
      revision: APP_REV, info: lab.info, slots, template: t, bootstrap: initial, scoring: [],
    };
    if (ledger) {
      buildVm();
      snapshot.salt = salt;
      if (recovery) {
        sri.ignore = extra(seed, KEYS[2]!, 3 * (workloads[2]! - 1) + 2);
      } else {
        snapshot.schema = LEDGER_SCHEMA;
      }
    } else {
      snapshot.receiptKey = signer.key;
    }
    await sri.startPool(initial.coin.coin);
    report('mining', 'SRI pool connected to Bitcoin Core over IPC.', {
      pool: `127.0.0.1:${sri.port}`, reward: t.coinbasevalue, tip: t.height - 1,
    });
    let scoreWorkers: Miner[] = [];
    try {
      scoreWorkers = await connect(sri, 'score', address);
      report('mining', 'Three miners received the shared opening contract.', {
        translator: scoreWorkers.map(m => `127.0.0.1:${m.port}`).join(', '),
      });
      if (ledger) {
        ledgerView = await scoreLedger(
          lab, sri, scoreWorkers, snapshot, initial, address, workloads, report, recovery,
        );
      } else {
        let prev = seed;
        const counts = new Map<number, number>();
        const schedule: number[] = [];
        for (let n = 0; n < Math.max(...workloads); n++) {
          for (let i = 0; i < workloads.length; i++) if (n < workloads[i]!) schedule.push(i);
        }
        for (let index = 0; index < schedule.length; index++) {
          const i = schedule[index]!;
          counts.set(i, (counts.get(i) ?? 0) + 1);
          const row = await submit(sri, scoreWorkers[i]!, i, t, initial, address, index, counts.get(i)!);
          prev = receipt(prev, row, index);
          row.signature = signer.sign(prev);
          snapshot.scoring.push(row);
          report('mining', `Pool accepted share ${index + 1} of ${slots} from ${NAMES[i]}.`, { credit: i });
        }
        snapshot.seal = prev;
      }
      saveJson(join(lab.folder, ledger ? 'ledger.json' : 'receipts.json'), snapshot);
    } finally {
      for (const miner of scoreWorkers) miner.close();
      sri.stop(KEYS.map((_key, i) => `score-${i}`));
    }
    const publicSigner = new ReceiptSigner(false);
    const p = verifyScores(snapshot, verifier, publicSigner);
    const payAddress = publicSigner.addressForCoin(p.coin.coin);
    const options: AnyRecord = {};
    if (recovery) {
      const amount = p.params.members.find((m: AnyRecord) => m.key === KEYS[2])!.amount;
      options.direct = { ...ledgerView, amount };
    } else if (ledger) {
      options.ledger = { ...ledgerView };
    }
    report('committed', 'Share window closed. Reopening channels for the payout contract.', {
      members: p.params.members, root: p.coin.root, ...options,
    });
    let payWorkers: Miner[] = [];
    try {
      payWorkers = await connect(sri, 'pay', payAddress);
      for (const w of payWorkers) {
        const expected = verifyScores(snapshot, builder, publicSigner);
        inspect(w.job, t, expected.coin.coin);
      }
      snapshot.refusals = verifyRefusals(snapshot, p, payWorkers[0], verifier, publicSigner);
      snapshot.jobs = payWorkers.map(w => w.job);
      report('committed', 'All three workers verified the exact payout.', {
        passed: ledger ? 'Ledger and payout checks' : 'Receipt and payout checks',
        translator: payWorkers.map(m => `127.0.0.1:${m.port}`).join(', '),
      });
      const finder = recovery ? 0 : 2;
      const win = await submit(sri, payWorkers[finder]!, finder, t, p, payAddress, 0, 1, true);
      snapshot.winner = win;
      const work = win.work;
      for (let i = 0; i < 24; i++) {
        if (lab.rpc('getbestblockhash') === work.hash) break;
        await sleep(500);
      }
      assert.equal(lab.rpc('getbestblockhash'), work.hash, 'Core did not receive SRI solution');
      snapshot.blockHeader = lab.rpc('getblockheader', work.hash, false);
      const block = lab.rpc('getblock', work.hash, 1);
      assert.equal(block.tx[0], work.txid, 'wrong coinbase');
      assert.equal(block.height, t.height, 'wrong coinbase');
      const output = lab.rpc('gettxout', work.txid, 0);
      assert(output && output.coinbase && output.scriptPubKey.hex === p.coin.coin &&
        Math.round(output.value * 100_000_000) === t.coinbasevalue, 'incorrect mined contract');
      const record = {
        mode: 'claims', info: lab.info, txid: work.txid, height: t.height,
        blockhash: work.hash, params: p.params, coin: p.coin,
      };
      verifyWinner(snapshot, record, verifier, publicSigner);
      saveJson(join(lab.folder, 'sri.json'), snapshot);
      saveJson(join(lab.folder, 'claims-winning.json'), record);
      report('maturing', 'SRI submitted the winning block. Core confirmed the shared coinbase.', {
        coinbase: record.txid, height: record.height, tip: record.height,
        passed: 'Winning header and coinbase',
      });
      return record;
    } finally {
      for (const miner of payWorkers) miner.close();
      sri.stop(KEYS.map((_key, i) => `pay-${i}`));
    }
  } finally {
    builder.close();
    verifier.close();
    sri.stop();
  }
}
