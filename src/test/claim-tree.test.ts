import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ClaimTree, leaf } from '../claim-tree.ts';

const hash = (...parts: Uint8Array[]) =>
  createHash('sha256').update(Buffer.concat(parts)).digest();
const empty = Buffer.alloc(32);
const pair = (l: Uint8Array, r: Uint8Array) => hash(Buffer.of(2), l, r);
const outputs = Array.from({ length: 1001 }, (_, i) => ({
  key: hash(Buffer.from(String(i))).toString('hex'), amount: 1_000_000 + i,
}));

function digest({ key, amount }: { key: string; amount: number }): Buffer {
  const sats = Buffer.alloc(8);
  new DataView(sats.buffer, sats.byteOffset, 8).setBigUint64(0, BigInt(amount), true);
  return hash(Buffer.of(1), Buffer.from(key, 'hex'), sats);
}

function fold(node: Buffer, index: number, proof: Buffer[]): Buffer {
  for (const sibling of proof) {
    node = index % 2 ? pair(sibling, node) : pair(node, sibling);
    index = Math.floor(index / 2);
  }
  return node;
}

test('commitment uses ordered authorization keys, positive LE64 amounts and zero padding', () => {
  const rows = outputs.slice(0, 3);
  rows[2] = { ...rows[2]!, amount: 2 ** 40 + 3 };
  const tree = new ClaimTree(rows, 2);
  const [a, b, c] = rows.map(digest);
  assert.deepEqual(leaf(Buffer.from(rows[2]!.key, 'hex'), rows[2]!.amount), c);
  assert.deepEqual(tree.root, pair(pair(a!, b!), pair(c!, empty)));
  assert.deepEqual(tree.proof(2), [empty, pair(a!, b!)]);
  assert.notDeepEqual(tree.root, new ClaimTree(rows.toReversed(), 2).root);
  assert.throws(() => tree.proof(3), /empty/);
});

test('all 1001 proofs verify, and updating siblings keeps arbitrary claim order valid', () => {
  const original = new ClaimTree(outputs);
  for (const [i, o] of outputs.entries()) {
    const proof = original.proof(i);
    assert.equal(proof.length, 16);
    assert.deepEqual(fold(digest(o), i, proof), original.root);
  }
  let tree = original;
  for (let n = 0; n < outputs.length; n++) {
    const i = (n * 503) % outputs.length;
    const proof = tree.proof(i);
    assert.deepEqual(fold(digest(outputs[i]!), i, proof), tree.root);
    const next = tree.remove(i);
    assert.deepEqual(fold(empty, i, proof), next.root);
    assert.notDeepEqual(fold(digest(outputs[i]!), i, proof), next.root);
    assert.throws(() => next.proof(i), /claimed/);
    assert.throws(() => next.remove(i), /claimed/);
    tree = next;
  }
  assert.deepEqual(tree.root, new ClaimTree([]).root);
  assert.deepEqual(original.remove(0).remove(999).root, original.remove(999).remove(0).root);
});

test('unspent claims need fresh proofs and changing output bytes invalidates membership', () => {
  const tree = new ClaimTree(outputs);
  const row = outputs[999]!;
  const old = tree.proof(999);
  const next = tree.remove(0);
  assert.notDeepEqual(fold(digest(row), 999, old), next.root);
  assert.deepEqual(fold(digest(row), 999, next.proof(999)), next.root);
  assert.notDeepEqual(fold(digest({ ...row, amount: row.amount + 1 }), 999, old), tree.root);
  assert.notDeepEqual(fold(digest({ ...row, key: outputs[0]!.key }), 999, old), tree.root);
  assert.notDeepEqual(fold(digest(row), 998, old), tree.root);
  const root = tree.root;
  tree.root.fill(0);
  old[0]!.fill(0);
  assert.deepEqual(fold(digest(row), 999, tree.proof(999)), root);
});

test('capacity, index, key, amount and depth boundaries', () => {
  const single = new ClaimTree(outputs.slice(0, 1), 0);
  assert.deepEqual(single.proof(0), []);
  assert.deepEqual(single.remove(0).root, empty);
  const full = new ClaimTree(outputs.slice(0, 4), 2);
  assert.deepEqual(fold(digest(outputs[3]!), 3, full.proof(3)), full.root);
  for (const i of [-1, 0.5, 4, NaN]) assert.throws(() => full.proof(i), /index/);
  assert.throws(() => new ClaimTree(outputs.slice(0, 5), 2), /count/);
  for (const d of [-1, 1.5, 53]) assert.throws(() => new ClaimTree([], d), /depth/);
  const out = outputs[0]!;
  assert.throws(() => new ClaimTree([out, { ...out, key: out.key.toUpperCase() }]), /duplicate/);
  for (const key of ['zz' + out.key.slice(2), out.key.slice(1), out.key + '00']) {
    assert.throws(() => new ClaimTree([{ ...out, key }]), /x-only/);
  }
  for (const amount of [-1, 0, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => new ClaimTree([{ ...out, amount }]), /sats/);
  }
  assert.throws(() => leaf(Buffer.alloc(31), 1), /32-byte/);
});
