import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContractEngine } from '../contracts.ts';
import { ReceiptSigner } from '../receipts.ts';
import { reconstruct, inspect } from '../sri-miner.ts';
import { KEYS, isRecoveryLedger, verifyWinner, winnerJobIndex } from '../sri-round.ts';
import { corroborate, verify } from '../sri-verify.ts';
import { verifyChain } from '../sri-chain.ts';
import { ROOT, readJson, uint64LE } from '../util.ts';

const DIR = join(ROOT, 'evidence', 'sri');
const DIRECT = join(ROOT, 'evidence', 'direct');
const POOL = join(ROOT, 'evidence', 'pool');
const read = (name: string) => readJson<any>(join(DIR, name));
const readDirect = (name: string) => readJson<any>(join(DIRECT, name));
const readPool = (name: string) => readJson<any>(join(POOL, name));

function validate(snapshot: any, record: any) {
  return verifyWinner(snapshot, record, new ContractEngine(), new ReceiptSigner(false));
}

test('receipts and winning header', () => {
  const snapshot = read('sri.json'), record = read('claims.json');
  const expected = validate(snapshot, record);
  const byKey = new Map(expected.params.members.map((m: any) => [m.key, m.amount]));
  assert.deepEqual(KEYS.map(k => byKey.get(k)), [624999000, 416666000, 208333000]);
  const win = snapshot.winner;
  assert.deepEqual(win.work, reconstruct(win.job, win.solution));
  corroborate(DIR, snapshot);
  verifyChain(DIR, snapshot, record);
});

test('SV1 acceptance alone is insufficient', () => {
  const snapshot = read('sri.json'), record = read('claims.json');
  snapshot.scoring[0].channel.shares_accepted = 0;
  assert.throws(() => validate(snapshot, record), /upstream acceptance/);
});

test('seal and receipt', () => {
  const snapshot = read('sri.json'), record = read('claims.json');
  const original = snapshot.seal;
  snapshot.seal = '00'.repeat(32);
  assert.throws(() => validate(snapshot, record), /receipt chain tip/);
  snapshot.seal = original;
  snapshot.scoring[1].signature = '00'.repeat(64);
  assert.throws(() => validate(snapshot, record), /invalid receipt/);
});

test('drop reassign duplicate', () => {
  for (const kind of ['drop', 'reassign', 'repeat']) {
    const snapshot = read('sri.json'), record = read('claims.json');
    const rows = snapshot.scoring;
    if (kind === 'drop') rows.pop();
    else if (kind === 'reassign') rows[0].key = KEYS[1];
    else rows[2] = structuredClone(rows[0]);
    assert.throws(() => validate(snapshot, record));
  }
});

test('tampered payout', () => {
  const snapshot = read('sri.json'), record = read('claims.json');
  record.params.members[0].amount += 1;
  record.params.members[1].amount -= 1;
  assert.throws(() => validate(snapshot, record), /payout vector/);
});

test('tampered winner', () => {
  const snapshot = read('sri.json'), record = read('claims.json');
  const sol = snapshot.winner.solution;
  sol.nonce = (parseInt(sol.nonce, 16) ^ 1).toString(16).padStart(8, '0');
  assert.throws(() => validate(snapshot, record), /incorrect header/);
});

test('wrong job', () => {
  const snapshot = read('sri.json'), record = read('claims.json');
  const script = record.coin.coin;
  for (const field of ['tip', 'reward', 'address', 'bits', 'witness', 'size']) {
    const job = structuredClone(snapshot.jobs[0]);
    const p = job.notify;
    if (field === 'tip') p[1] = '00'.repeat(32);
    else if (field === 'reward') {
      p[3] = p[3].replace(Buffer.from(uint64LE(snapshot.template.coinbasevalue)).toString('hex'),
        Buffer.from(uint64LE(snapshot.template.coinbasevalue - 1)).toString('hex'));
    } else if (field === 'address') p[3] = p[3].replace(script, '5120' + KEYS[2]);
    else if (field === 'bits') p[6] = '1d00ffff';
    else if (field === 'witness') p[3] = p[3].replace('aa21a9ed', 'aa21a9ef');
    else job.size += 1;
    assert.throws(() => inspect(job, snapshot.template, script));
  }
});

test('header gap and fake batch', () => {
  const snapshot = read('sri.json'), record = read('claims.json');
  const folder = mkdtempSync(join(tmpdir(), 'stratumv2-arkade-test-'));
  try {
    for (const filename of ['claim-exit.json', 'bitcoin-block.hex', 'chain.json']) {
      copyFileSync(join(DIR, filename), join(folder, filename));
    }
    const blocks = read('chain.json');
    blocks.splice(50, 1);
    writeFileSync(join(folder, 'chain.json'), JSON.stringify(blocks));
    assert.throws(() => verifyChain(folder, snapshot, record), /disconnected block/);
    record.confirmedIn = record.blockhash;
    assert.throws(() => verifyChain(DIR, snapshot, record), /missing transaction confirmation/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('stock pool ledger capture uses normal schema and accepted logs', () => {
  const snapshot = readPool('sri.json');
  assert.equal(isRecoveryLedger(snapshot), false);
  assert.equal(winnerJobIndex(snapshot), 2);
  assert.equal(winnerJobIndex(readDirect('sri.json')), 0);
  assert.equal(winnerJobIndex(read('sri.json')), 2);
  assert(snapshot.scoring.every((row: any) => !row.ignored));
  corroborate(POOL, snapshot);
});

test('stock pool ledger logs reject omission and missing acknowledgment', () => {
  const snapshot = readPool('sri.json');
  assert.equal(isRecoveryLedger(readDirect('sri.json')), true);
  const missingSchema = structuredClone(snapshot);
  delete missingSchema.schema;
  assert.throws(() => corroborate(POOL, missingSchema), /unexpected SV2 acknowledgment status/);
  const omitted = structuredClone(snapshot);
  omitted.scoring.at(-1).ignored = true;
  assert.throws(() => corroborate(POOL, omitted), /unexpected SV2 acknowledgment status/);
  const folder = mkdtempSync(join(tmpdir(), 'stratumv2-ledger-logs-'));
  try {
    for (const name of ['pool.log', 'score-0.log', 'score-1.log', 'score-2.log',
      'pay-0.log', 'pay-1.log', 'pay-2.log']) {
      copyFileSync(join(POOL, name), join(folder, name));
    }
    const pool = readFileSync(join(folder, 'pool.log'), 'utf8');
    writeFileSync(join(folder, 'pool.log'), pool +
      '\nSRI_LAB_IGNORED client_id=1 SubmitSharesExtended(channel_id=2, sequence_number=1)\n');
    assert.throws(() => corroborate(folder, snapshot), /unexpected number of drops/);
    writeFileSync(join(folder, 'pool.log'), pool);
    const unacknowledged = structuredClone(snapshot);
    const last = unacknowledged.scoring[unacknowledged.scoring.length - 1];
    last.channel.shares_accepted += 1;
    last.channel.last_share_sequence_number += 1;
    assert.throws(() => corroborate(folder, unacknowledged), /unexpected SV2 acknowledgment status/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
