import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { ContractEngine } from '../contracts.ts';
import { MANY_WINDOW, Peer } from '../pool.ts';
import { ROOT, ZERO, bytesFromHex, display, hash256, readJson } from '../util.ts';

const T: any = {
  height: 106, transactions: [], bits: '207fffff', coinbasevalue: 5_000_000_000,
  curtime: 1800000000, version: 536870912, previousblockhash: '11'.repeat(32),
  default_witness_commitment: '6a24aa21a9ed' +
    Buffer.from(hash256(new Uint8Array(64))).toString('hex'),
};
const KEYS: string[] = Object.values(readJson<Record<string, string>>(join(ROOT, 'miners.json')));
const INFO = readJson<any>(join(ROOT, 'evidence', 'many.json')).info;

function peerAtBoundary(): { peer: Peer; sdk: ContractEngine } {
  const sdk = new ContractEngine();
  sdk.key = KEYS[27]!;
  const peer = new Peer(sdk, INFO.operator, 'many', INFO.delegate);
  peer.tip = bytesFromHex('42'.repeat(32));
  peer.chain.set('42'.repeat(32), { depth: 127, history: [...KEYS, ...KEYS.slice(0, 27)] });
  return { peer, sdk };
}

test('share weight rounding single coin and no recipient signatures', () => {
  const { peer, sdk } = peerAtBoundary();
  const p = peer.plan(T, sdk.key!);
  assert.equal(p.coins.length, 1);
  assert.equal(p.groups[0]!.length, 100);
  assert.equal(p.window.length, MANY_WINDOW);
  const net = T.coinbasevalue - 2000;
  assert.equal(p.groups[0]!.reduce((n, m) => n + m.amount, 0), net);
  for (const m of p.groups[0]!) {
    const count = p.window.filter(k => k === m.key).length;
    assert.ok(Math.abs(m.amount * MANY_WINDOW - net * count) < MANY_WINDOW);
  }
  const share = peer.work(T, p.offer, [], bytesFromHex('726f6c6c'));
  const work = peer.accept(T, share);
  assert.notEqual(display(hash256(work.coinbase)), p.txid);
  assert.deepEqual(peer.plan(T, KEYS[28]!).window, [...p.window.slice(1), KEYS[28]!]);
});

test('reject 101 recipients instead of silently truncating', () => {
  const { peer } = peerAtBoundary();
  assert.throws(() => peer.plan(T, INFO.operator), /too many recipients/);
});

test('delegate and last payee are bound', () => {
  const { peer, sdk } = peerAtBoundary();
  const p = peer.plan(T, sdk.key!);
  const alteredJob = p.offer.job.slice();
  alteredJob[alteredJob.length - 1] = (alteredJob[alteredJob.length - 1]! ^ 1);
  assert.throws(() => peer.inspect(T, { ...p.offer, job: alteredJob }), /job differs/);
  (peer as any).delegate = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
  const altered = peer.plan(T, sdk.key!);
  assert.notEqual(p.coins[0]!.coin, altered.coins[0]!.coin);
  assert.throws(() => peer.inspect(T, p.offer), /job differs/);
  const args = { operator: INFO.operator, mode: 'many', delegate: INFO.delegate };
  const changed = p.groups[0]!.map(m => ({ ...m }));
  changed[changed.length - 1]!.amount -= 1;
  changed[0]!.amount += 1;
  const other = sdk.call('contract', { members: changed, ...args });
  assert.notEqual(other.payoutHash, p.coins[0]!.payoutHash);
  assert.notEqual(other.coin, p.coins[0]!.coin);
  assert.equal(other.amount, p.coins[0]!.amount);
});

test('many bootstrap is guarded with one payee', () => {
  const sdk = new ContractEngine();
  sdk.key = KEYS[0]!;
  const peer = new Peer(sdk, INFO.operator, 'many', INFO.delegate);
  const p = peer.plan(T, sdk.key!);
  assert.deepEqual(p.offer.parent, ZERO);
  assert.equal(p.coins[0]!.outputs.length, 1);
  assert(p.coins[0]!.leaf.includes(INFO.delegate));
  peer.accept(T, peer.work(T, p.offer, []));
});
