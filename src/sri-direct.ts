import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SHARE_TARGET } from './pool.ts';
import { inspect, reconstruct, solve } from './sri-miner.ts';
import {
  KEYS, NAMES, checkWork, extra, identity, manifest, submit, waitChannel,
} from './sri-round.ts';
import { describeLedger, runLedger } from './share-ledger.ts';
import { saveJson, uint32LE, bytesFromHex, check, hash256 } from './util.ts';
import type { AnyRecord } from './util.ts';

function docker(args: string[], input?: string): string {
  const result = spawnSync('docker', args, {
    input, encoding: 'utf8', timeout: 60_000,
  });
  if (result.error) throw result.error;
  check(result.status === 0, result.stderr || `docker ${args[0]} failed`);
  return result.stdout.trim();
}

export function nonceFor(ticket: AnyRecord, valid: boolean): string {
  const prefix = bytesFromHex(ticket.prefix);
  for (let n = 0; n < 100_000; n++) {
    const nonce = uint32LE(n);
    const high = hash256(Buffer.concat([Buffer.from(prefix), Buffer.from(nonce)]))[31]!;
    if ((valid && 128 <= high && high < 192) || (!valid && high >= 192)) {
      return Buffer.from(nonce).toString('hex');
    }
  }
  throw new Error('no test nonce');
}

export function bitcoinState(lab: any): AnyRecord {
  return { tip: lab.rpc('getbestblockhash'), mempool: lab.rpc('getrawmempool', false, true) };
}

export function fundLedger(lab: any, address: string): string {
  check(address.startsWith('tark1'), 'expected an offchain regtest address');
  const raw = docker([
    'exec', lab.project + '-arkd', 'ark', 'send', '--to', address,
    '--amount', '20000', '--password', 'secret',
  ]);
  return JSON.parse(raw).txid;
}

async function fund(lab: any, spec: AnyRecord): Promise<AnyRecord> {
  const meta = describeLedger(spec);
  const txid = fundLedger(lab, meta.address);
  const funding = await runLedger({ action: 'funding', spec, url: lab.url, txid });
  console.log('Offchain ledger funding', funding.txid);
  return { spec, meta, funding, steps: [] };
}

export async function scoreLedger(
  lab: any, sri: any, workers: any[], snapshot: AnyRecord, initial: AnyRecord,
  address: string, workloads: number[], report: (phase: string, detail: string, data?: AnyRecord) => void,
  recovery: boolean,
): Promise<AnyRecord> {
  check(('schema' in snapshot) === !recovery, 'unexpected ledger schema');
  const seed = initial.params.round;
  const t = snapshot.template;
  const jobs = workers.map(w => w.job);
  for (const job of jobs) inspect(job, t, initial.coin.coin);
  const { spec, tickets } = manifest(jobs, seed, lab.info, snapshot.slots);
  const before = bitcoinState(lab);
  const book = await fund(lab, spec);
  snapshot.ledger = book;
  snapshot.openingJobs = jobs;
  snapshot.before = before;
  saveJson(join(lab.folder, 'opening.json'), snapshot);
  const schedule: number[] = [];
  for (let n = 0; n < Math.max(...workloads); n++) {
    for (let i = 0; i < workloads.length; i++) if (n < workloads[i]!) schedule.push(3 * n + i);
  }
  const dropped = 3 * (workloads[2]! - 1) + 2;
  if (recovery) {
    const at = schedule.indexOf(dropped);
    check(at >= 0, 'missing recovery slot');
    schedule.splice(at, 1);
    schedule.push(dropped);
  }
  const finalSlot = schedule[schedule.length - 1]!;
  const viewKey = recovery ? 'direct' : 'ledger';
  let view: AnyRecord = recovery
    ? { miner: NAMES[2], slot: dropped, poolShares: 0, credits: 0, submitted: 0, recovered: false }
    : { poolShares: 0, credits: 0, submitted: 0 };
  report('mining', 'Opened an offchain share ledger with 32 candidate jobs per rig.', { [viewKey]: view });
  let cursor = book.funding;
  for (const slot of schedule) {
    const i = slot % 3;
    const seq = Math.floor(slot / 3) + 1;
    const droppedNow = recovery && slot === dropped;
    let row: AnyRecord;
    if (droppedNow) {
      const worker = workers[i]!;
      const key = KEYS[i]!;
      const who = identity(address, key);
      const prior = await waitChannel(sri, who, seq - 1);
      const solution = solve(worker.job, t, initial.coin.coin, extra(seed, key, slot), SHARE_TARGET, false);
      const work = reconstruct(worker.job, solution);
      const response = await worker.submit(solution);
      let seen = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        const logs = sri.logs('pool');
        if (logs.split(/\r?\n/).some((line: string) => line.includes('SRI_LAB_IGNORED') &&
          line.includes(solution.extra2))) {
          seen = true;
          break;
        }
        await sleep(250);
      }
      if (!seen) throw new Error('pool did not record the intentional drop');
      await sleep(1300);
      const after = await waitChannel(sri, who, seq - 1);
      row = {
        key, job: worker.job, solution, response, work, channel: after, ignored: true, before: prior,
      };
      checkWork(row, t, initial.coin, address, seed, slot, seq, false, true);
      view = { ...view, submitted: schedule.length, shareHash: work.hash };
      report('mining', 'SRI deliberately ignored Rig 03’s valid submission. No upstream acknowledgment.',
        { direct: view, passed: 'Intentional pool omission' });
    } else {
      row = await submit(sri, workers[i]!, i, t, initial, address, slot, seq);
    }
    row.slot = slot;
    snapshot.scoring.push(row);
    const ticket: AnyRecord = { ...tickets[slot]!, nonce: row.work.header.slice(152) };
    check(row.work.header === ticket.prefix + ticket.nonce, 'header differs from approved job');
    const params: AnyRecord = {};
    if (slot === finalSlot) {
      const first = snapshot.scoring[0];
      const replay: AnyRecord = { ...tickets[first.slot]!, nonce: first.work.header.slice(152) };
      const otherKey = KEYS.find(key => key !== ticket.miner)!;
      params.test = { invalidNonce: nonceFor(ticket, false), otherKey, replay };
      if (recovery) saveJson(join(lab.folder, 'ignored.json'), row);
    }
    let step: AnyRecord;
    if (droppedNow) docker(['pause', sri.containers.pool]);
    try {
      if (droppedNow) {
        const status = docker(['inspect', '--format', '{{.State.Paused}}', sri.containers.pool]);
        check(status === 'true', 'pool was not suspended');
        report('mining', 'SRI pool paused. Rig 03 is submitting directly to Arkade.');
      }
      step = await runLedger({
        action: 'credit', spec, url: lab.url, txid: cursor.txid, vout: cursor.vout ?? 0,
        ticket, ...params,
      });
    } finally {
      if (droppedNow) docker(['unpause', sri.containers.pool]);
    }
    book.steps.push(step);
    cursor = step;
    const count = book.steps.length;
    view = { ...view, poolShares: count - Number(droppedNow), submitted: count, credits: count };
    if (droppedNow) {
      view = { ...view, recovered: true, ledgerTx: step.txid };
      report('mining', 'Rig 03 submitted the omitted work directly. Arkade credited it without a pool signature.',
        { credit: i, direct: view, passed: 'Direct Arkade credit' });
    } else {
      if (!recovery) view.ledgerTx = step.txid;
      report('mining', `Pool accepted ${NAMES[i]} share. Arkade recorded credit ${count}.`,
        { credit: i, [viewKey]: view });
    }
  }
  const unused = tickets.find(x => !schedule.includes(x.slot));
  if (unused) {
    book.closed = await runLedger({
      action: 'credit', spec, url: lab.url, txid: cursor.txid, vout: 0,
      ticket: { ...unused, nonce: nonceFor(unused, true) }, closed: true,
    });
  }
  snapshot.after = bitcoinState(lab);
  snapshot.seal = cursor.txid;
  assert.deepEqual(before, snapshot.after, 'Bitcoin tip or mempool changed during accounting');
  assert.equal(before.tip, t.previousblockhash, 'Bitcoin tip or mempool changed during accounting');
  assert.deepEqual(before.mempool.txids, [], 'Bitcoin tip or mempool changed during accounting');
  view = { ...view, ledgerTx: cursor.txid, extraBitcoinTxs: 0 };
  report('mining', 'Accounting complete. Bitcoin tip and mempool sequence stayed unchanged.',
    { [viewKey]: view, passed: 'No Bitcoin accounting transactions' });
  return view;
}
