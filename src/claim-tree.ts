import { createHash } from 'node:crypto';

const LEAF = Buffer.of(1);
const BRANCH = Buffer.of(2);

export function leaf(key: Uint8Array, amount: number): Buffer {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new TypeError('expected 32-byte key');
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError('expected positive integer sats');
  const sats = Buffer.alloc(8);
  sats.writeBigUInt64LE(BigInt(amount));
  return createHash('sha256').update(LEAF).update(key).update(sats).digest();
}

interface Node {
  hash: Buffer;
  left?: Node;
  right?: Node;
}

function pair(left: Node, right: Node): Node {
  const hash = createHash('sha256').update(BRANCH).update(left.hash).update(right.hash).digest();
  return { left, right, hash };
}

const empty: Node[] = [{ hash: Buffer.alloc(32) }];

function build(outputs: Array<{ key: string; amount: number }>, depth: number): Node {
  const seen = new Set<string>();
  let nodes: Node[] = [];
  for (const { key, amount } of outputs) {
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/i.test(key)) throw new TypeError('expected x-only key');
    const id = key.toLowerCase();
    if (seen.has(id)) throw new Error('duplicate miner key');
    seen.add(id);
    nodes.push({ hash: leaf(Buffer.from(id, 'hex'), amount) });
  }
  for (let h = 0; h < depth; h++) {
    if (!empty[h + 1]) empty.push(pair(empty[h]!, empty[h]!));
    const parents: Node[] = [];
    for (let i = 0; i < nodes.length; i += 2) parents.push(pair(nodes[i]!, nodes[i + 1] ?? empty[h]!));
    nodes = parents;
  }
  return nodes[0] ?? empty[depth]!;
}

export class ClaimTree {
  readonly depth: number;
  #node: Node;

  constructor(outputs: Array<{ key: string; amount: number }>, depth = 16) {
    if (!Number.isInteger(depth) || depth < 0 || depth > 52) throw new RangeError('invalid tree depth');
    if (!Array.isArray(outputs) || outputs.length > 2 ** depth) throw new RangeError('invalid payout count');
    this.depth = depth;
    this.#node = build(outputs, depth);
    Object.freeze(this);
  }

  get root(): Buffer {
    return Buffer.from(this.#node.hash);
  }

  #path(index: number): Array<{ right: number; sibling: Node }> {
    if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** this.depth) {
      throw new RangeError('invalid leaf index');
    }
    let node = this.#node;
    const path: Array<{ right: number; sibling: Node }> = [];
    for (let h = this.depth - 1; h >= 0; h--) {
      const right = Math.floor(index / 2 ** h) % 2;
      path.push({ right, sibling: (right ? node.left : node.right)! });
      node = right ? node.right! : node.left!;
    }
    if (node === empty[0]) throw new Error('empty or previously claimed leaf');
    return path.reverse();
  }

  proof(index: number): Buffer[] {
    return this.#path(index).map(({ sibling }) => Buffer.from(sibling.hash));
  }

  remove(index: number): ClaimTree {
    const next = new ClaimTree([], this.depth);
    next.#node = this.#path(index).reduce(
      (node, { right, sibling }) => right ? pair(sibling, node) : pair(node, sibling),
      empty[0]!,
    );
    return next;
  }
}
