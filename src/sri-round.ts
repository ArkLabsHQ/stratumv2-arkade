import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { hex } from '@scure/base';
import { BLOCK_TARGET, FEE, SHARE_TARGET, split } from './pool.ts';
import { ContractEngine } from './contracts.ts';
import { inspect, reconstruct, solve } from './sri-miner.ts';
import { ReceiptSigner } from './receipts.ts';
import { auditLedger, describeLedger } from './share-ledger.ts';
import { VM } from './regtest.ts';
import {
  ROOT, bytesFromHex, check as utilCheck, hash256, readJson, uint32LE, uint64LE,
} from './util.ts';
import type { AnyRecord } from './util.ts';

export const NAMES = ['Rig 01', 'Rig 02', 'Rig 03'];
export const LEDGER_SCHEMA = 'sri-arkade-ledger/v1';
export const KEYS: string[] = Object.values(
  readJson<Record<string, string>>(`${ROOT}/miners.json`),
).slice(0, NAMES.length);
export const MAX_TARGET = (1n << 256n) - 1n;

export function isRecoveryLedger(snapshot: AnyRecord): boolean {
  if (!('ledger' in snapshot)) {
    assert(!('schema' in snapshot), 'unexpected ledger schema');
    return false;
  }
  if (!('schema' in snapshot)) return true;
  assert.equal(snapshot.schema, LEDGER_SCHEMA, 'unexpected ledger schema');
  return false;
}

export function winnerJobIndex(snapshot: AnyRecord): number {
  return isRecoveryLedger(snapshot) ? 0 : 2;
}

function digest(...parts: Array<string | Uint8Array>): string {
  let h = createHash('sha256');
  for (const part of parts) h = h.update(part);
  return h.digest('hex');
}

function targetLE(): Uint8Array {
  return Uint8Array.from(Buffer.from(SHARE_TARGET.toString(16).padStart(64, '0'), 'hex'));
}

export function epoch(t: AnyRecord, info: AnyRecord, publicKey: string, slots: number): string {
  assert(3 <= slots && slots <= 96, 'unsupported slot count');
  assert.equal((t.transactions ?? []).length, 0, 'demo requires an empty regtest mempool');
  assert.equal(t.default_witness_commitment,
    '6a24aa21a9ed' + Buffer.from(hash256(new Uint8Array(64))).toString('hex'),
  'wrong BIP141 commitment');
  return digest('ark-sri/score/v1', hex.decode(t.previousblockhash),
    uint32LE(t.height), uint64LE(t.coinbasevalue), uint32LE(FEE), uint32LE(slots), targetLE(),
    ...([info.operator, info.delegate, publicKey, ...KEYS].map(k => hex.decode(k))));
}

export function plan(
  contracts: ContractEngine, t: AnyRecord, info: AnyRecord, tag: string, keys: string[],
): { params: AnyRecord; coin: AnyRecord } {
  const members = split(keys, t.coinbasevalue - FEE, keys.length);
  const params = {
    mode: 'claims', operator: info.operator, delegate: info.delegate, members, round: tag,
  };
  const coin = contracts.call('contract', params);
  assert.equal(coin.amount, t.coinbasevalue, 'incorrect total');
  return { params, coin };
}

export function extra(tag: string, key: string, index: number): string {
  return digest('ark-sri/worker/v1', hex.decode(tag), hex.decode(key), uint32LE(index)).slice(0, 32);
}

export function identity(address: string, key: string): string {
  return 'sri/solo/' + address + '/' + key;
}

export function checkWork(
  row: AnyRecord, template: AnyRecord, coin: AnyRecord, address: string, tag: string,
  index: number, seq: number, winning = false, ignored = false,
): AnyRecord {
  const { key, job, solution, channel } = row;
  assert(KEYS.includes(key) && job.size === 16 && solution.extra2 === extra(tag, key, index),
    'wrong share owner or slot');
  assert.equal(channel.user_identity, identity(address, key), 'unexpected SRI identity');
  assert.equal(job.extra1, channel.extranonce_prefix_hex, 'wrong SV2 channel prefix');
  assert(BigInt('0x' + channel.target_hex) === MAX_TARGET && channel.share_batch_size === 1,
    'unexpected SRI target or batching');
  const expected = seq - (ignored ? 1 : 0);
  assert.equal(channel.shares_rejected, 0, 'missing upstream acceptance');
  assert.equal(channel.shares_accepted, expected, 'missing upstream acceptance');
  assert.equal(channel.last_share_sequence_number || 0, expected, 'missing upstream acceptance');
  assert.equal(channel.blocks_found, winning ? 1 : 0, 'missing upstream acceptance');
  assert(row.response.result === true && !row.response.error, 'SV1 submit failed');
  inspect(job, template, coin.coin);
  const work = reconstruct(job, solution);
  assert.deepEqual(work, row.work, 'incorrect header or coinbase');
  const value = BigInt('0x' + work.hash);
  assert(value <= SHARE_TARGET && (value <= BLOCK_TARGET) === winning, 'wrong work target');
  return work;
}

export function receipt(prev: string, row: AnyRecord, index: number): string {
  const channel = row.channel;
  return digest('ark-sri/receipt/v1', hex.decode(prev), hex.decode(row.key),
    uint32LE(index), uint32LE(channel.client_id), uint32LE(channel.channel_id),
    uint32LE(channel.last_share_sequence_number ?? 0), hex.decode(row.work.header));
}

export function manifest(
  jobs: AnyRecord[], seed: string, info: AnyRecord, limit: number,
): { spec: AnyRecord; tickets: AnyRecord[] } {
  const tickets: AnyRecord[] = [];
  let layer: Uint8Array[] = [];
  for (let slot = 0; slot < 96; slot++) {
    const i = slot % 3;
    const job = jobs[i]!;
    const key = KEYS[i]!;
    const solution = { extra2: extra(seed, key, slot), ntime: job.notify[7], nonce: '00000000' };
    const prefix = bytesFromHex(reconstruct(job, solution).header).slice(0, 76);
    layer.push(Uint8Array.from(createHash('sha256')
      .update(Uint8Array.of(1)).update(uint32LE(slot)).update(hex.decode(key)).update(prefix)
      .digest()));
    tickets.push({ slot, miner: key, prefix: Buffer.from(prefix).toString('hex'), proof: '' });
  }
  assert.equal(new Set(tickets.map(t => t.prefix)).size, 96, 'reused worker prefix');
  layer.push(...Array.from({ length: 32 }, () => new Uint8Array(32)));
  for (let level = 0; level < 7; level++) {
    for (let slot = 0; slot < tickets.length; slot++) {
      tickets[slot]!.proof += Buffer.from(layer[(slot >> level) ^ 1]!).toString('hex');
    }
    const next: Uint8Array[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      next.push(Uint8Array.from(createHash('sha256')
        .update(Uint8Array.of(2)).update(layer[i]!).update(layer[i + 1]!).digest()));
    }
    layer = next;
  }
  return {
    spec: {
      operator: info.operator, rescue: info.delegate,
      jobsRoot: Buffer.from(layer[0]!).toString('hex'), limit,
    },
    tickets,
  };
}

export function verifyLedger(
  s: AnyRecord, contracts: ContractEngine, publicKey: ReceiptSigner, chain?: AnyRecord[],
): { params: AnyRecord; coin: AnyRecord } {
  const { template: t, info, slots: limit, scoring: rows } = s;
  const recovery = isRecoveryLedger(s);
  assert(!('receiptKey' in s) && rows.every((r: AnyRecord) => !('signature' in r)), 'unexpected receipt');
  assert.equal(rows.length, limit, 'incomplete scoring window');
  const seed = epoch(t, info, s.salt, limit);
  const opening = plan(contracts, t, info, seed, KEYS);
  assert.deepEqual(opening, s.bootstrap, 'incorrect opening job');
  const address = publicKey.addressForCoin(opening.coin.coin);
  const jobs = s.openingJobs;
  assert(jobs.length === KEYS.length && new Set(jobs.map((j: AnyRecord) => j.extra1)).size === KEYS.length,
    'bad channels');
  for (const job of jobs) inspect(job, t, opening.coin.coin);
  const { spec, tickets } = manifest(jobs, seed, info, limit);
  const book = s.ledger;
  assert.deepEqual(book.spec, spec, 'invalid job commitment');
  assert.equal(book.steps.length, limit, 'missing ledger transition');
  assert.deepEqual(s.before, s.after, 'unexpected Bitcoin activity during accounting');
  assert.equal(s.before.tip, t.previousblockhash, 'unexpected Bitcoin activity during accounting');
  assert.deepEqual(s.before.mempool.txids, [], 'unexpected Bitcoin activity during accounting');
  assert('mempool_sequence' in s.before.mempool, 'unexpected Bitcoin activity during accounting');
  const seen = new Set<number>();
  const counts = new Map<number, number>();
  for (let pos = 0; pos < rows.length; pos++) {
    const row = rows[pos], step = book.steps[pos];
    const slot = row.slot;
    assert(0 <= slot && slot < 96 && slot === step.slot && !seen.has(slot), 'duplicate or mismatched slot');
    seen.add(slot);
    const i = slot % 3;
    assert.equal(row.key, KEYS[i], 'wrong share owner or slot');
    assert.deepEqual(row.job, jobs[i], 'wrong share owner or slot');
    counts.set(i, (counts.get(i) ?? 0) + 1);
    const seq = counts.get(i)!;
    const ignored = recovery && pos === limit - 1;
    assert.equal(seq, Math.floor(slot / 3) + 1, 'bad slot sequence');
    if (recovery) assert.equal(Boolean(row.ignored), ignored, 'bad slot sequence');
    else assert(!row.ignored, 'unexpected omitted share');
    const work = checkWork(row, t, opening.coin, address, seed, slot, seq, false, ignored);
    assert.equal(work.header.slice(0, 152), tickets[slot]!.prefix, 'unexpected header');
    if (ignored) {
      assert.equal(i, 2, 'bad slot sequence');
      for (const key of ['client_id', 'channel_id', 'user_identity', 'shares_accepted',
        'shares_rejected', 'last_share_sequence_number', 'blocks_found']) {
        assert.equal(row.channel[key], row.before[key], 'pool acknowledged the omitted share');
      }
    }
  }
  assert.equal(counts.size, 3, 'missing miner');
  for (let pos = 0; pos < limit - 1; pos++) {
    const earlier = book.steps[pos].refused;
    assert(Array.isArray(earlier), 'missing refusal');
    assert.equal(earlier.length, 0, 'unexpected ledger refusal');
  }
  const refused = book.steps[limit - 1]!.refused;
  assert(Array.isArray(refused), 'missing refusal');
  assert.equal(refused.length, 4, 'missing refusal');
  assert.deepEqual(new Set(refused.map((f: AnyRecord) => f.name)),
    new Set(['invalid proof of work', 'changed beneficiary', 'replayed credit', 'removed prior credit']),
    'missing refusal');
  for (const entry of refused) {
    assert.match(String(entry.reason),
      /failed to execute arkade script|arkade script execution failed/i, 'unexpected refusal reason');
  }
  if (limit < 96) {
    assert(Array.isArray(book.closed) && book.closed.length === 1, 'window did not close');
    assert.equal(book.closed[0].name, 'credit after closure', 'window did not close');
    assert.match(String(book.closed[0].reason),
      /failed to execute arkade script|arkade script execution failed/i,
      'unexpected closure refusal');
  }
  assert.equal(s.seal, book.steps[book.steps.length - 1].txid, 'unrecognized ledger tip');
  const audited = auditLedger({ spec: book.spec, meta: book.meta, funding: book.funding, steps: book.steps });
  const requests = audited.requests;
  for (let i = 0; i < requests.length; i++) {
    const row = rows[i];
    Object.assign(requests[i], { header: row.work.header, miner: row.key, slot: row.slot });
  }
  const encoded = requests.map((r: AnyRecord) => JSON.stringify(r)).join('\n') + '\n';
  const result = spawnSync(VM, ['ledger'], { input: encoded, encoding: 'utf8', cwd: ROOT });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || 'ledger VM failed');
  const entries = result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  assert.equal(entries.length, limit, 'incomplete VM replay');
  for (let i = 0; i < book.steps.length; i++) {
    const entry = entries[i], step = book.steps[i];
    assert(entry.accepted && entry.signaturesVerified && entry.txid === step.txid &&
      /^[0-9a-f]{64}$/.test(String(entry.checkpointTxid)),
      `ledger verification failed ${JSON.stringify(entry)}`);
  }
  if (chain !== undefined) {
    const virtual = new Set<string>([book.funding.txid]);
    for (const entry of entries) {
      virtual.add(entry.txid);
      virtual.add(entry.checkpointTxid);
    }
    for (const block of chain) {
      for (const txid of block.tx) assert(!virtual.has(txid), 'accounting transaction appeared in a Bitcoin block');
    }
  }
  const state = Buffer.from(audited.state, 'hex');
  const expectedState = Buffer.alloc(132);
  for (let i = 0; i < 128; i++) expectedState[i] = seen.has(i) ? 1 : 0;
  expectedState.writeUInt32LE(limit, 128);
  assert.equal(audited.txid, s.seal, 'wrong ledger state');
  assert(Buffer.from(state).equals(expectedState), 'wrong ledger state');
  const funding = book.funding;
  const tag = digest('stratarkade/v2/ledger', hex.decode(seed), hex.decode(funding.txid),
    uint32LE(funding.vout), hex.decode(s.seal), state);
  return plan(contracts, t, info, tag,
    tickets.filter((_ticket, i) => state[i] === 1).map(ticket => ticket.miner));
}

export function verifyScores(
  snapshot: AnyRecord, contracts: ContractEngine, signer: ReceiptSigner, chain?: AnyRecord[],
): { params: AnyRecord; coin: AnyRecord } {
  if ('ledger' in snapshot) return verifyLedger(snapshot, contracts, signer, chain);
  isRecoveryLedger(snapshot);
  const t = snapshot.template, info = snapshot.info, pub = snapshot.receiptKey;
  const rows = snapshot.scoring;
  assert.equal(rows.length, snapshot.slots, 'incomplete scoring window');
  const seed = epoch(t, info, pub, rows.length);
  const old = plan(contracts, t, info, seed, KEYS);
  const address = signer.addressForCoin(old.coin.coin);
  assert.deepEqual(old, snapshot.bootstrap, 'incorrect opening job');
  let prev = seed;
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  const channels = new Map<string, string>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const key = row.key;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    checkWork(row, t, old.coin, address, seed, index, counts.get(key)!);
    const channel = row.channel;
    const cid = `${channel.client_id},${channel.channel_id},${channel.extranonce_prefix_hex}`;
    assert(!channels.has(key) || channels.get(key) === cid, 'changed scoring channel');
    channels.set(key, cid);
    const work = row.work.hash;
    assert(!seen.has(work), 'duplicate scoring share');
    seen.add(work);
    prev = receipt(prev, row, index);
    assert(signer.check(prev, row.signature, pub), 'invalid receipt chain');
  }
  assert(counts.size === KEYS.length && new Set(channels.values()).size === KEYS.length,
    'missing or reused miner channel');
  assert.equal(prev, snapshot.seal, 'wrong receipt chain tip');
  const tag = digest('ark-sri/pay/v1', hex.decode(seed), hex.decode(prev));
  return plan(contracts, t, info, tag, rows.map((r: AnyRecord) => r.key));
}

export function verifyWinner(
  snapshot: AnyRecord, record: AnyRecord, contracts: ContractEngine,
  signer: ReceiptSigner, chain?: AnyRecord[],
): { params: AnyRecord; coin: AnyRecord } {
  const expected = verifyScores(snapshot, contracts, signer, chain);
  assert.deepEqual(expected.coin, record.coin, 'incorrect payout vector');
  assert.deepEqual(expected.params, record.params, 'incorrect payout vector');
  const win = snapshot.winner;
  const work = checkWork(win, snapshot.template, expected.coin,
    signer.addressForCoin(expected.coin.coin), expected.params.round, 0, 1, true);
  assert.equal(work.hash, record.blockhash, 'unexpected winner');
  assert.equal(work.txid, record.txid, 'unexpected winner');
  assert.equal(record.height, snapshot.template.height, 'wrong reward height');
  assert.deepEqual(record.info, snapshot.info, 'wrong operator');
  assert.equal(record.mode, 'claims', 'wrong operator');
  assert.equal(work.header, snapshot.blockHeader, 'Core header does not match');
  return expected;
}

export function verifyRefusals(
  snapshot: AnyRecord, p: AnyRecord, miner: AnyRecord, verifier: ContractEngine, signer: ReceiptSigner,
): AnyRecord {
  const refused = (fn: () => unknown, needle: string): string => {
    try {
      fn();
    } catch (e: any) {
      const message = String(e.message).split(/\r?\n/)[0]!;
      utilCheck(message.includes(needle), `unexpected rejection: ${message}`);
      return message;
    }
    throw new Error('accepted incorrect payout job');
  };
  const short = structuredClone(snapshot);
  short.scoring.pop();
  const relabel = structuredClone(snapshot);
  relabel.scoring[0].key = KEYS[1];
  const stale = structuredClone(snapshot);
  const ledger = 'ledger' in snapshot;
  if (ledger) stale.seal = '00'.repeat(32);
  else stale.scoring[0].signature = '00'.repeat(64);
  const fake = structuredClone(miner.job);
  const script = p.coin.coin;
  fake.notify[3] = fake.notify[3].replace(script, '5120' + KEYS[0]);
  utilCheck(JSON.stringify(fake) !== JSON.stringify(miner.job), 'payout not found in job suffix');
  const failures: AnyRecord = {
    omission: refused(() => verifyScores(short, verifier, signer), 'incomplete'),
    reassign: refused(() => verifyScores(relabel, verifier, signer), 'wrong share owner'),
    diversion: refused(() => inspect(fake, snapshot.template, script), 'wrong payout'),
  };
  const reason = ledger ? 'unrecognized ledger tip' : 'invalid receipt';
  failures[ledger ? 'tip' : 'unsigned'] = refused(() => verifyScores(stale, verifier, signer), reason);
  return failures;
}

export function prepareLedgerBook(
  jobs: AnyRecord[], seed: string, info: AnyRecord, limit: number,
): { spec: AnyRecord; tickets: AnyRecord[]; meta: AnyRecord } {
  const { spec, tickets } = manifest(jobs, seed, info, limit);
  return { spec, tickets, meta: describeLedger(spec) };
}

export async function waitChannel(sri: any, who: string, count: number): Promise<AnyRecord> {
  const deadline = Date.now() + 26_000;
  let rows: AnyRecord[] = [];
  while (Date.now() < deadline) {
    rows = (await sri.channels()).filter((r: AnyRecord) => r.user_identity === who);
    if (rows.length === 1 && rows[0]!.shares_accepted >= count) return rows[0]!;
    if (rows.some(r => r.shares_rejected)) throw new Error('pool rejected work: ' + JSON.stringify(rows));
    await sleep(280);
  }
  throw new Error(`pool failed to acknowledge ${who} at ${count}: ${JSON.stringify(rows)}`);
}

export async function submit(
  sri: any, miner: any, i: number, t: AnyRecord, p: AnyRecord, address: string,
  index: number, seq: number, winning = false,
): Promise<AnyRecord> {
  const key = KEYS[i]!, tag = p.params.round, script = p.coin.coin;
  const solution = solve(miner.job, t, script, extra(tag, key, index), SHARE_TARGET, winning);
  const work = reconstruct(miner.job, solution);
  const response = await miner.submit(solution);
  const channel = await waitChannel(sri, identity(address, key), seq);
  const row = { key, job: miner.job, solution, response, work, channel };
  checkWork(row, t, p.coin, address, tag, index, seq, winning);
  return row;
}
