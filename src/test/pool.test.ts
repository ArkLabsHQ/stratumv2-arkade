import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ContractEngine } from '../contracts.ts';
import {
  BLOCK_TARGET, Peer, SHARE_TARGET, Work, reconstruct, split,
} from '../pool.ts';
import * as sv2 from '../sv2.ts';
import {
  ZERO, bytesFromHex, display, hash256, sameBytes, uint32LE,
} from '../util.ts';

const T: any = {
  height: 106, transactions: [], bits: '207fffff', coinbasevalue: 5_000_000_000,
  curtime: 1800000000, version: 536870912, previousblockhash: '11'.repeat(32),
  default_witness_commitment: '6a24aa21a9ed' +
    Buffer.from(hash256(new Uint8Array(64))).toString('hex'),
};

test('equal work rounding conserves value', () => {
  for (const sats of [9001, 9002, 9003, 9004]) {
    const window = ['b', 'a', 'b', 'b'];
    const m = split(window, sats);
    assert.equal(m.reduce((n, r) => n + r.amount, 0), sats);
    assert.deepEqual(split(window.slice().reverse(), sats), m);
    assert.ok(Math.abs(m[0]!.amount - sats / 4) <= 0.5);
  }
  assert.deepEqual(split(['b', 'a'], 901)[0], { key: 'a', amount: 451 });
});

test('offline payees need no signatures even with rolled extranonce', () => {
  const guard = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
  for (const [mode, delegate] of [['delegated', null], ['guarded', guard]] as const) {
    const a = new Peer(new ContractEngine('A'), new ContractEngine('O').key!, mode, delegate);
    const b = new Peer(new ContractEngine('B'), new ContractEngine('O').key!, mode, delegate);
    const first = a.work(T, a.plan(T, a.sdk.key!).offer, []);
    b.accept(T, first);
    const plan = b.plan(T, b.sdk.key!);
    assert.equal(plan.coins.length, 1);
    assert.equal(plan.coins[0]!.outputs.length, 2);
    assert.throws(() => b.sign(T, plan.offer), /no pre-signing/);
    const share = b.work(T, plan.offer, [], bytesFromHex('726f6c6c'));
    assert.notEqual(display(hash256(b.accept(T, share).coinbase)), plan.txid);
  }
});

test('guarded job binds the independent delegate before hashing', () => {
  const operators = new ContractEngine('O').key!;
  const keys = [
    '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
    'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
  ];
  const a = new ContractEngine('A');
  assert.throws(() => new Peer(a, operators, 'guarded'), /delegate configuration/);
  const [good, changed] = keys.map(k => new Peer(a, operators, 'guarded', k));
  const first = good!.work(T, good!.plan(T, a.key!).offer, []);
  for (const peer of [good!, changed!]) peer.accept(T, first);
  const job = changed!.plan(T, new ContractEngine('B').key!).offer;
  assert.throws(() => good!.inspect(T, job), /job differs/);
});

test('cannot rewrite or omit previous share before hashing', () => {
  const a = new ContractEngine('A'), b = new ContractEngine('B'), op = new ContractEngine('O');
  const x = new Peer(a, op.key!, 'pair'), y = new Peer(b, op.key!, 'pair');
  const first = x.plan(T, a.key!).offer;
  const firstShare = x.work(T, first, []);
  x.accept(T, firstShare);
  y.accept(T, firstShare);
  const omit = y.plan(T, b.key!, ZERO).offer;
  assert.throws(() => y.work(T, omit, []), /best share tip/);
  assert.throws(() => y.inspect(T, { ...omit, parent: bytesFromHex('07'.repeat(32)) }, { mining: false }),
    /unknown share parent/);
  const p = y.plan(T, b.key!);
  assert.throws(() => x.work(T, p.offer, []), /credits someone else/);
});

test('wrong recipient or template is refused before signing', () => {
  const a = new ContractEngine('A'), b = new ContractEngine('B'), op = new ContractEngine('O');
  const x = new Peer(a, op.key!, 'pair'), y = new Peer(b, op.key!, 'pair');
  const first = x.plan(T, a.key!).offer;
  const share = x.work(T, first, []);
  x.accept(T, share);
  y.accept(T, share);
  const p = y.plan(T, b.key!);
  const job = sv2.decode(p.offer.job) as sv2.NewExtendedMiningJob;
  const suffixHex = Buffer.from(job.coinbase_tx_suffix).toString('hex')
    .replace(p.coins[0]!.coin, '5120' + op.key!);
  const bad = { ...job, coinbase_tx_suffix: bytesFromHex(suffixHex) };
  for (const j of [bad, { ...job, merkle_path: [ZERO] }, { ...job, version: 1 }]) {
    assert.throws(() => x.sign(T, { ...p.offer, job: sv2.encode(j) }), /differs/);
  }
  assert.throws(() => x.sign({ ...T, previousblockhash: '22'.repeat(32) }, p.offer), /differs/);
  assert.throws(() => x.sign({ ...T, coinbasevalue: T.coinbasevalue - 1 }, p.offer), /reward/);
});

test('solo window rolls and never asks another miner to sign', () => {
  const a = new ContractEngine('A'), b = new ContractEngine('B'), op = new ContractEngine('O');
  const peer = new Peer(a, op.key!, 'solo'), other = new Peer(b, op.key!, 'solo');
  let p: any;
  const sequence = [other, peer, peer, peer, peer];
  for (let i = 0; i < sequence.length; i++) {
    const miner = sequence[i]!;
    p = miner.plan(T, miner.sdk.key!);
    const share = miner.work(T, p.offer, [], uint32LE(i));
    peer.accept(T, share);
    other.accept(T, share);
  }
  assert.deepEqual(p.window, [a.key, a.key, a.key, a.key]);
  assert.equal(p.coins.length, 1);
  assert.equal(p.groups[0].length, 1);
});

test('no mining without the complete signed exit', () => {
  const a = new ContractEngine('A'), b = new ContractEngine('B'), op = new ContractEngine('O');
  const x = new Peer(a, op.key!, 'pair'), y = new Peer(b, op.key!, 'pair');
  const first = x.plan(T, a.key!).offer;
  const s = x.work(T, first, []);
  for (const peer of [x, y]) peer.accept(T, s);
  const p = y.plan(T, b.key!);
  const sigs = [x.sign(T, p.offer), y.sign(T, p.offer)];
  for (const bad of [[], [sigs[0]], [sigs[1], sigs[0]], [sigs[0], sigs[0]]]) {
    assert.throws(() => y.work(T, p.offer, bad as string[]), /exit/);
  }
  assert.throws(() => op.call('sign', p.input(0)), /wrong signer/);
  y.work(T, p.offer, sigs);
});

test('even block level work cannot credit a redirected share', () => {
  const a = new ContractEngine('A'), op = new ContractEngine('O');
  const x = new Peer(a, op.key!, 'pair');
  const first = x.plan(T, a.key!).offer;
  const job = sv2.decode(first.job) as sv2.NewExtendedMiningJob;
  const coin = x.plan(T, a.key!, ZERO).coins[0]!;
  const suffixHex = Buffer.from(job.coinbase_tx_suffix).toString('hex').replace(coin.coin, '5120' + op.key!);
  const bad = { ...first, job: sv2.encode({ ...job, coinbase_tx_suffix: bytesFromHex(suffixHex) }) };
  const base = sv2.decode(x.work(T, first, []).submit) as sv2.SubmitSharesExtended;
  for (let n = 0; n < 500; n++) {
    const submit = sv2.encode({ ...base, nonce: n });
    if (reconstruct(bad, submit).value <= BLOCK_TARGET) {
      assert.throws(() => x.accept(T, { offer: bad, signatures: [], submit }), /differs/);
      return;
    }
  }
  assert.fail('missing block-level PoW fixture');
});

test('extranonce changes signed outpoint', () => {
  const a = new ContractEngine('A'), b = new ContractEngine('B'), op = new ContractEngine('O');
  const x = new Peer(a, op.key!, 'pair'), y = new Peer(b, op.key!, 'pair');
  const first = x.plan(T, a.key!).offer;
  const s0 = x.work(T, first, []);
  x.accept(T, s0); y.accept(T, s0);
  const p = y.plan(T, b.key!);
  const sigs = [x.sign(T, p.offer), y.sign(T, p.offer)];
  const s = y.work(T, p.offer, sigs);
  const extra = bytesFromHex('01000000');
  assert.throws(() => y.work(T, p.offer, sigs, extra), /extranonce/);
  const base = sv2.decode(s.submit) as sv2.SubmitSharesExtended;
  const rolled = sv2.encode({ ...base, extranonce: extra });
  assert.throws(() => x.accept(T, { ...s, submit: rolled }), /signed outpoint/);
  const newId = display(hash256(reconstruct(s.offer, rolled).coinbase));
  assert.throws(() => a.call('verify', { signatures: sigs, ...p.input(0), txid: newId }),
    /bad exit signature/);
});

test('replay relabelling and insufficient work', () => {
  const a = new ContractEngine('A'), b = new ContractEngine('B'), op = new ContractEngine('O');
  const x = new Peer(a, op.key!, 'pair');
  const first = x.plan(T, a.key!).offer;
  const s = x.work(T, first, []);
  x.accept(T, s);
  assert.throws(() => x.accept(T, s), /duplicate/);
  assert.throws(() => x.accept(T, { ...s, offer: { ...first, miner: b.key! } }), /differs/);
  const msg = sv2.decode(s.submit) as sv2.SubmitSharesExtended;
  for (let n = 0; n < 500; n++) {
    const bad = sv2.encode({ ...msg, nonce: n });
    if (reconstruct(first, bad).value > SHARE_TARGET) {
      assert.throws(() => x.accept(T, { ...s, submit: bad }), /insufficient PoW/);
      return;
    }
  }
  assert.fail('missing invalid PoW fixture');
});

test('forks converge and higher work wins', () => {
  const a = new ContractEngine('A'), b = new ContractEngine('B'), op = new ContractEngine('O');
  const pa = new Peer(a, op.key!, 'solo'), pb = new Peer(b, op.key!, 'solo');
  const sa = pa.work(T, pa.plan(T, a.key!).offer, []);
  const sb = pb.work(T, pb.plan(T, b.key!).offer, []);
  const da = pa.accept(T, sa).digest, db = pb.accept(T, sb).digest;
  const loser = Buffer.compare(Buffer.from(da), Buffer.from(db)) > 0 ? pa : pb;
  const nextShare = loser.work(T, loser.plan(T, loser.sdk.key!).offer, [], bytesFromHex('726f6c6c'));
  pa.accept(T, sb);
  pb.accept(T, sa);
  const expected = Buffer.compare(Buffer.from(da), Buffer.from(db)) <= 0 ? da : db;
  assert(sameBytes(pa.tip, expected));
  assert(sameBytes(pa.tip, pb.tip));
  for (const peer of [pa, pb]) peer.accept(T, nextShare);
  assert(sameBytes(pa.tip, pb.tip));
  assert.deepEqual(pa.chain.get(Buffer.from(pa.tip).toString('hex')),
    { depth: 2, history: [loser.sdk.key, loser.sdk.key] });
});
