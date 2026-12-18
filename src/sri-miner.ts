import { createInterface, type Interface } from 'node:readline';
import { createConnection, type Socket } from 'node:net';
import { hex } from '@scure/base';
import * as sv2 from './sv2.ts';
import {
  BLOCK_TARGET, BITS, SHARE_TARGET, branch,
} from './pool.ts';
import {
  bytesFromHex, check, concatBytes, display, field, fromLE, hash256, uint32LE,
} from './util.ts';
import type { AnyRecord } from './util.ts';

function word(value: string): number {
  const raw = bytesFromHex(value, 4);
  return Buffer.from(raw).readUInt32BE(0);
}

function previous(value: string): Uint8Array {
  const raw = bytesFromHex(value, 32);
  const out = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 4) Buffer.from(raw.subarray(i, i + 4)).reverse().copy(out, i);
  return Uint8Array.from(out);
}

function coinbase(job: AnyRecord, extra2: string): Uint8Array {
  const p = job.notify;
  return concatBytes(bytesFromHex(p[2]), bytesFromHex(job.extra1),
    bytesFromHex(extra2, job.size), bytesFromHex(p[3]));
}

export function inspect(job: AnyRecord, template: AnyRecord, scriptHex: string): void {
  const p = job.notify;
  check(Array.isArray(p) && p.length === 9, 'malformed mining.notify');
  check(Number.isInteger(job.size) && 1 <= job.size && job.size <= 32, 'invalid extranonce size');
  check(Number.isFinite(job.difficulty) && job.difficulty > 0, 'invalid difficulty');
  check(display(previous(p[1])) === template.previousblockhash, 'wrong previous block');
  check(word(p[5]) === template.version, 'wrong block version');
  check(word(p[6]) === parseInt(template.bits, 16) && parseInt(template.bits, 16) === BITS,
    'wrong regtest bits');
  check(template.mintime <= word(p[7]) && word(p[7]) <= template.curtime + 7200,
    'job time outside template bounds');
  const expectedPath = branch(template.transactions ?? []);
  const path = p[4].map((h: string) => bytesFromHex(h, 32));
  check(path.length === expectedPath.length &&
    path.every((h: Uint8Array, i: number) => Buffer.from(h).equals(Buffer.from(expectedPath[i]!))),
  'wrong Merkle path');
  const height = template.height;
  check(17 <= height && height < 150 * 33, 'unsupported regtest height');
  const reward = Number(5_000_000_000n >> BigInt(Math.floor(height / 150))) +
    (template.transactions ?? []).reduce((sum: number, tx: AnyRecord) => sum + tx.fee, 0);
  check(reward === template.coinbasevalue, 'incorrect regtest subsidy or fees');
  const pay = bytesFromHex(scriptHex, 34);
  check(pay[0] === 0x51 && pay[1] === 0x20, 'expected a P2TR payout');
  const cb = coinbase(job, '00'.repeat(job.size));
  check(cb.length >= 51 && (Buffer.from(cb.subarray(0, 4)).readUInt32LE(0) === 1 ||
    Buffer.from(cb.subarray(0, 4)).readUInt32LE(0) === 2), 'expected a stripped coinbase');
  check(Buffer.from(cb.subarray(4, 41)).equals(Buffer.concat([
    Uint8Array.of(1), new Uint8Array(32), Uint8Array.of(0xff, 0xff, 0xff, 0xff),
  ])), 'expected a stripped coinbase');
  const length = cb[41]!;
  check(2 <= length && length <= 100 && cb.length >= 42 + length + 9, 'bad coinbase script length');
  const bitLength = Math.floor(Math.log2(height)) + 1;
  const heightSize = Math.floor(bitLength / 8) + 1;
  const encodedHeight = field(Uint8Array.from(Buffer.from(
    height.toString(16).padStart(heightSize * 2, '0'), 'hex').reverse()));
  check(Buffer.from(cb.subarray(42, 42 + length)).subarray(0, encodedHeight.length)
    .equals(Buffer.from(encodedHeight)), 'wrong BIP34 coinbase height');
  const start = bytesFromHex(p[2]).length;
  const end = start + bytesFromHex(job.extra1).length + job.size;
  check(42 + encodedHeight.length <= start && start < end && end <= 42 + length,
    'extranonce must be contained in coinbase script after height');
  const offset = 42 + length + 4;
  const expected: Uint8Array[] = [concatBytes(
    Uint8Array.from(Buffer.from((BigInt(reward)).toString(16).padStart(16, '0'), 'hex').reverse()),
    field(pay),
  )];
  const commitment = template.default_witness_commitment;
  if (commitment !== undefined && commitment !== null) {
    const witness = bytesFromHex(commitment, 38);
    check(Buffer.from(witness.subarray(0, 6)).toString('hex') === '6a24aa21a9ed',
      'bad witness commitment');
    expected.push(concatBytes(new Uint8Array(8), field(witness)));
  }
  check(cb[offset] === expected.length, 'wrong payout, extra output or witness commitment');
  check(Buffer.from(cb.subarray(offset + 1, -4)).equals(Buffer.concat(expected.map(x => Buffer.from(x)))) ||
    Buffer.from(cb.subarray(offset + 1, -4)).equals(
      Buffer.concat(expected.slice().reverse().map(x => Buffer.from(x)))), 'wrong payout, extra output or witness commitment');
  check(Buffer.from(cb.subarray(-4)).readUInt32LE(0) < height, 'non-final coinbase locktime');
}

export function reconstruct(job: AnyRecord, solution: AnyRecord): AnyRecord {
  const p = job.notify;
  const cb = coinbase(job, solution.extra2);
  const digest = hash256(cb);
  let root = digest;
  for (const sibling of p[4]) root = hash256(concatBytes(root, bytesFromHex(sibling, 32)));
  const ntime = word(solution.ntime);
  check(ntime === word(p[7]), 'unexpected time rolling in fixture');
  const header = concatBytes(
    uint32LE(word(p[5])), previous(p[1]), root,
    uint32LE(ntime), uint32LE(word(p[6])), uint32LE(word(solution.nonce)),
  );
  return {
    header: Buffer.from(header).toString('hex'),
    hash: display(hash256(header)),
    coinbase: Buffer.from(cb).toString('hex'),
    txid: display(digest),
  };
}

export function solve(
  job: AnyRecord, template: AnyRecord, scriptHex: string, extra2Hex: string,
  target: bigint, block: boolean,
): AnyRecord {
  inspect(job, template, scriptHex);
  check(target > 0n && target < (1n << 256n), 'invalid share target');
  check(block || target > BLOCK_TARGET + 1n, 'share target admits only network blocks');
  const candidate = { extra2: extra2Hex, ntime: job.notify[7], nonce: '00000000' };
  const prefix = bytesFromHex(reconstruct(job, candidate).header).subarray(0, 76);
  for (let nonce = 0; nonce < 100_000; nonce++) {
    const header = concatBytes(prefix, uint32LE(nonce));
    const value = fromLE(hash256(header));
    if (value <= target && (block ? value <= BLOCK_TARGET : value >= (1n << 255n))) {
      return { ...candidate, nonce: nonce.toString(16).padStart(8, '0') };
    }
  }
  throw new Error('no matching regtest share within the demo nonce budget');
}

type Waiter = { resolve: (msg: AnyRecord) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };

export class Miner {
  readonly port: number;
  readonly name: string;
  private socket!: Socket;
  private reader!: Interface;
  private queue: AnyRecord[] = [];
  private waiters: Waiter[] = [];
  private closed = false;

  private constructor(port: number, name: string) {
    this.port = port;
    this.name = name;
  }

  get job(): AnyRecord {
    return this.currentJob;
  }

  private currentJob: AnyRecord = {};
  sequence = 2;

  static async connect(port: number, name: string): Promise<Miner> {
    const miner = new Miner(port, name);
    const deadline = Date.now() + 30_000;
    while (true) {
      try {
        await new Promise<void>((resolve, reject) => {
          const socket = createConnection({ host: '127.0.0.1', port });
          const timer = setTimeout(() => { socket.destroy(); reject(new Error('connect timeout')); }, 4000);
          socket.once('connect', () => { clearTimeout(timer); miner.socket = socket; resolve(); });
          socket.once('error', err => { clearTimeout(timer); reject(err); });
        });
        break;
      } catch (err) {
        if (Date.now() >= deadline) throw err;
        await new Promise(r => setTimeout(r, 250));
      }
    }
    miner.socket.setNoDelay(true);
    miner.reader = createInterface({ input: miner.socket });
    miner.reader.on('line', line => miner.onLine(line));
    miner.socket.on('error', err => miner.fail(err));
    miner.socket.on('close', () => miner.fail(new Error('translator disconnected or message exceeds limit')));
    try {
      miner.send(1, 'mining.subscribe', ['ArkadeRegtest/1.0']);
      miner.send(2, 'mining.authorize', [miner.name, 'x']);
      let authorized = false;
      const deadlineAt = Date.now() + 30_000;
      while (!authorized || Object.keys(miner.currentJob).length < 4) {
        const msg = await miner.read(deadlineAt);
        if (msg.id === 1) {
          const [, extra1, size] = msg.result;
          miner.currentJob.extra1 = extra1;
          miner.currentJob.size = size;
        } else if (msg.id === 2) {
          check(msg.result === true, 'worker authorization failed');
          authorized = true;
        } else if (msg.method === 'mining.set_difficulty') {
          miner.currentJob.difficulty = msg.params[0];
        } else if (msg.method === 'mining.notify') {
          miner.currentJob.notify = msg.params;
        }
      }
      return miner;
    } catch (err) {
      miner.close();
      throw err;
    }
  }

  private onLine(line: string): void {
    let message: AnyRecord;
    try {
      message = JSON.parse(line);
    } catch {
      this.fail(new Error('translator sent invalid JSON'));
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(`SV1 request failed: ${JSON.stringify(message.error)}`));
      else waiter.resolve(message);
    } else {
      this.queue.push(message);
    }
  }

  private fail(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  private send(sequence: number, method: string, params: unknown[]): void {
    this.socket.write(JSON.stringify({ id: sequence, method, params }) + '\n');
  }

  private read(deadline: number): Promise<AnyRecord> {
    if (this.queue.length) {
      const msg = this.queue.shift()!;
      if (msg.error) return Promise.reject(new Error(`SV1 request failed: ${JSON.stringify(msg.error)}`));
      return Promise.resolve(msg);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new Error('translator response deadline exceeded'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w.timer !== timer);
        reject(new Error('translator response deadline exceeded'));
      }, remaining);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async submit(solution: AnyRecord): Promise<AnyRecord> {
    this.sequence++;
    this.send(this.sequence, 'mining.submit', [
      this.name, this.currentJob.notify[0], solution.extra2, solution.ntime, solution.nonce,
    ]);
    const deadline = Date.now() + 15_000;
    while (true) {
      const msg = await this.read(deadline);
      if (msg.id === this.sequence) {
        check(msg.result === true, `translator rejected share: ${JSON.stringify(msg)}`);
        return msg;
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.fail(new Error('miner closed'));
    try { this.reader?.close(); } catch {}
    try { this.socket?.destroy(); } catch {}
  }
}
