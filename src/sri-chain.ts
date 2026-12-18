import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BLOCK_TARGET, BITS } from './pool.ts';
import { ROOT, check, display, hash256, readJson, saveJson } from './util.ts';
import type { AnyRecord } from './util.ts';

async function rpc(port: number, method: string, args: unknown[]): Promise<any> {
  const batch = args.map((params, id) => ({ jsonrpc: '2.0', id, method, params }));
  const auth = Buffer.from('admin1:123').toString('base64');
  const reply = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(batch),
    signal: AbortSignal.timeout(30_000),
  });
  if (!reply.ok) throw new Error(`Bitcoin RPC ${reply.status}`);
  const rows = await reply.json() as Array<{ id: number; result: any }>;
  const results = new Map(rows.map(r => [r.id, r.result]));
  return args.map((_a, i) => results.get(i));
}

export async function captureChain(folder: string, port: number): Promise<void> {
  const [start] = await rpc(port, 'getblockcount', [[]]);
  const [end] = await rpc(port, 'getblockcount', [[]]);
  void start;
  const record = readJson(join(folder, 'claims.json'));
  const height = record.height;
  check(100 <= end - height && end - height <= 150, 'unexpected regtest tip');
  const ids: string[] = await rpc(port, 'getblockhash',
    Array.from({ length: end - height + 1 }, (_v, i) => [height + i]));
  const headers: string[] = await rpc(port, 'getblockheader', ids.map(id => [id, false]));
  const blocks: AnyRecord[] = await rpc(port, 'getblock', ids.map(id => [id, 1]));
  saveJson(join(folder, 'chain.json'),
    headers.map((header, i) => ({ header, tx: blocks[i]!.tx })));
  const [raw] = await rpc(port, 'getblock', [[ids[0]!, 0]]);
  writeFileSync(join(folder, 'bitcoin-block.hex'), raw + '\n', { encoding: 'ascii', flag: 'wx' });
}

export function verifyChain(folder: string, snapshot: AnyRecord, record: AnyRecord): void {
  const blocks = readJson<AnyRecord[]>(join(folder, 'chain.json'));
  const withdrawal = readJson<AnyRecord>(join(folder, 'claim-exit.json'));
  const raw = readFileSync(join(folder, 'bitcoin-block.hex'), 'utf8').trim();
  check(blocks[0]!.header === snapshot.blockHeader && blocks[0]!.tx.length === 1 &&
    blocks[0]!.tx[0] === record.txid, 'wrong coinbase block');
  const stripped = snapshot.winner.work.coinbase;
  const coinbase = stripped.slice(0, 8) + '0001' + stripped.slice(8, -8) +
    '0120' + '00'.repeat(32) + stripped.slice(-8);
  check(raw === snapshot.blockHeader + '01' + coinbase &&
    record.prevTransactions.includes(coinbase), 'raw coinbase does not match winning job and batch');
  let prev = snapshot.template.previousblockhash;
  const heights = new Map<string, number>();
  for (const [offset, b] of blocks.entries()) {
    const header = Buffer.from(b.header, 'hex');
    check(header.length === 80 && display(header.subarray(4, 36)) === prev, 'disconnected block header');
    prev = display(hash256(header));
    check(Buffer.from(header.subarray(72, 76)).readUInt32LE(0) === BITS &&
      BigInt('0x' + prev) <= BLOCK_TARGET, 'invalid regtest proof of work');
    const txids: string[] = b.tx;
    check(txids.length > 0 && new Set(txids).size === txids.length, 'invalid block tx list');
    let layer: Uint8Array[] = txids.map(t => Uint8Array.from(Buffer.from(t, 'hex').reverse()));
    check(layer.every(t => t.length === 32), 'wrong transaction ID length');
    while (layer.length > 1) {
      if (layer.length % 2) layer.push(layer[layer.length - 1]!);
      const next: Uint8Array[] = [];
      for (let i = 0; i < layer.length; i += 2) {
        next.push(hash256(Buffer.concat([Buffer.from(layer[i]!), Buffer.from(layer[i + 1]!)])));
      }
      layer = next;
    }
    check(Buffer.from(layer[0]!).equals(Buffer.from(header.subarray(36, 68))),
      'incorrect block Merkle root');
    heights.set(prev, offset);
  }
  const included = (blockHash: string, txid: string): number => {
    const pos = heights.get(blockHash);
    check(pos !== undefined && blocks[pos]!.tx.slice(1).includes(txid),
      'missing transaction confirmation');
    return pos;
  };
  const batch = included(record.confirmedIn, record.batch.commitment);
  check(batch >= 100, 'premature coinbase spend');
  let last = batch;
  for (const leg of withdrawal.branch) {
    const pos = included(leg.unrolledIn, leg.treeTxid);
    check(pos > last, 'unexpected unroll order');
    last = pos;
  }
  const final = included(withdrawal.confirmedIn, withdrawal.payout.txid);
  check(final - last >= Number(record.info.unilateralExitDelay), 'premature withdrawal');
  check(final === blocks.length - 1, 'unexpected chain tip');
  console.log(`Verified the header chain from H=${record.height} to ${record.height + final}, including boarding at H+${batch}.`);
}
