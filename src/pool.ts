import { createHash } from 'node:crypto';
import { hex } from '@scure/base';
import * as sv2 from './sv2.ts';
import { ContractEngine } from './contracts.ts';
import {
  ZERO, check, compact, concatBytes, display, field, fromLE, hash256, output,
  sameBytes, uint32LE,
} from './util.ts';
import type { AnyRecord } from './util.ts';

export const WINDOW = 4;
export const MANY_WINDOW = 128;
export const FEE = 2000;
export const SHARE_TARGET = (3n << 254n) - 1n;
export const BITS = 0x207fffff;
export const BLOCK_TARGET = 0x7fffffn << (8n * BigInt(0x20 - 3));
export const PREFIX = Uint8Array.from(Buffer.from('AP'));
export const EXTRA = new Uint8Array(4);

function bytesToKey(raw: Uint8Array): string {
  return Buffer.from(raw).toString('hex');
}

function asKey(value: string | Uint8Array): string {
  return typeof value === 'string' ? value : Buffer.from(value).toString('hex');
}

export function split(
  window: Array<string | Uint8Array>, total: number, limit = WINDOW,
): Array<{ key: string; amount: number }> {
  const keys = window.map(asKey);
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  check(keys.length > 0 && keys.length <= limit && total > 0, 'bad window or amount');
  const units = new Map<string, [number, number]>();
  for (const [key, count] of counts) {
    const product = total * count;
    units.set(key, [Math.floor(product / keys.length), product % keys.length]);
  }
  const ranked = [...units.keys()].sort((a, b) => {
    const ra = units.get(a)![1], rb = units.get(b)![1];
    if (ra !== rb) return rb - ra;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const remainder = total - [...units.values()].reduce((sum, [q]) => sum + q, 0);
  const bonus = new Set(ranked.slice(0, remainder));
  return [...units.keys()].sort().map(key => ({
    key, amount: units.get(key)![0] + (bonus.has(key) ? 1 : 0),
  }));
}

export function branch(transactions: AnyRecord[]): Uint8Array[] {
  let layer: Uint8Array[] = [ZERO,
    ...transactions.map(t => Uint8Array.from(Buffer.from(t.txid, 'hex').reverse()))];
  const path: Uint8Array[] = [];
  while (layer.length > 1) {
    if (layer.length % 2) layer.push(layer[layer.length - 1]!);
    path.push(layer[1]!);
    const next: Uint8Array[] = [];
    for (let i = 0; i < layer.length; i += 2) next.push(hash256(concatBytes(layer[i]!, layer[i + 1]!)));
    layer = next;
  }
  return path;
}

export function coinbaseParts(
  template: AnyRecord, commitment: Uint8Array, contracts: AnyRecord[],
): { left: Uint8Array; right: Uint8Array } {
  const height = template.height;
  check(17 <= height && height < 32768, 'unsupported fixture height');
  const bitLength = Math.floor(Math.log2(height)) + 1;
  const heightSize = Math.floor(bitLength / 8) + 1;
  const heightBytes = Uint8Array.from(Buffer.from(
    height.toString(16).padStart(heightSize * 2, '0'), 'hex').reverse());
  const script = concatBytes(field(heightBytes), field(commitment),
    compact(PREFIX.length + EXTRA.length));
  const start = concatBytes(
    Uint8Array.of(2, 0, 0, 0, 1), ZERO, new Uint8Array([0xff, 0xff, 0xff, 0xff]),
    compact(script.length + PREFIX.length + EXTRA.length), script,
  );
  const outputs = [
    ...contracts.map(c => output(BigInt(c.amount), hex.decode(c.coin))),
    output(0, hex.decode(template.default_witness_commitment)),
  ];
  const end = concatBytes(
    new Uint8Array([0xff, 0xff, 0xff, 0xff]), compact(outputs.length),
    ...outputs, new Uint8Array(4),
  );
  return { left: start, right: end };
}

export interface Offer {
  parent: Uint8Array;
  miner: string;
  job: Uint8Array;
  prev: Uint8Array;
}

function offerEquals(a: Offer, b: Offer): boolean {
  return a.miner === b.miner && sameBytes(a.parent, b.parent) &&
    sameBytes(a.job, b.job) && sameBytes(a.prev, b.prev);
}

export class Plan {
  readonly offer: Offer;
  readonly window: string[];
  readonly groups: Array<Array<{ key: string; amount: number }>>;
  readonly coins: AnyRecord[];
  readonly txid: string;

  constructor(
    offer: Offer,
    window: string[],
    groups: Array<Array<{ key: string; amount: number }>>,
    coins: AnyRecord[],
    txid: string,
  ) {
    this.offer = offer;
    this.window = window;
    this.groups = groups;
    this.coins = coins;
    this.txid = txid;
  }

  input(index: number): AnyRecord {
    return {
      members: this.groups[index], txid: this.txid, vout: index,
      operator: this.coins[index]!.operator,
    };
  }
}

export interface Share {
  offer: Offer;
  signatures: string[];
  submit: Uint8Array;
}

export class Work {
  readonly coinbase: Uint8Array;
  readonly header: Uint8Array;

  constructor(coinbase: Uint8Array, header: Uint8Array) {
    this.coinbase = coinbase;
    this.header = header;
  }

  get digest(): Uint8Array {
    return hash256(this.header);
  }

  get value(): bigint {
    return fromLE(this.digest);
  }

  block(template: AnyRecord): Uint8Array {
    const txs = template.transactions.map((t: AnyRecord) => hex.decode(t.data));
    const cb = this.coinbase;
    const witness = concatBytes(
      cb.slice(0, 4), Uint8Array.of(0, 1), cb.slice(4, -4),
      Uint8Array.of(1, 0x20), ZERO, cb.slice(-4),
    );
    return concatBytes(this.header, compact(1 + txs.length), witness, ...txs);
  }
}

export function reconstruct(offer: Offer, submit: Uint8Array): Work {
  const job = sv2.decode(offer.job);
  const prev = sv2.decode(offer.prev);
  const share = sv2.decode(submit);
  check(!('coinbase_tx_prefix' in share) && !('prev_hash' in share), 'expected share');
  check('sequence_number' in share && share.ntime === (prev as sv2.SetNewPrevHash).min_ntime,
    'outside frozen template time');
  const result = sv2.reconstruct(
    job as sv2.NewExtendedMiningJob, prev as sv2.SetNewPrevHash,
    share as sv2.SubmitSharesExtended, PREFIX, { extranonce_size: EXTRA.length },
  );
  return new Work(result.coinbase, result.header);
}

export function claimRound(
  template: AnyRecord, parent: Uint8Array, miner: string, windowSize: number,
): string {
  return createHash('sha256').update('sv2-claims/v1')
    .update(hex.decode(template.previousblockhash))
    .update(uint32LE(template.height)).update(uint32LE(windowSize))
    .update(parent).update(hex.decode(miner)).digest('hex');
}

export class Peer {
  readonly windowSize: number;
  readonly chain: Map<string, { depth: number; history: string[] }>;
  readonly sdk: ContractEngine;
  readonly operator: string;
  readonly mode: string;
  readonly delegate?: string | null;
  tip: Uint8Array = ZERO;

  constructor(
    sdk: ContractEngine,
    operator: string,
    mode: string,
    delegate?: string | null,
    claimWindow = MANY_WINDOW,
  ) {
    this.sdk = sdk;
    this.operator = operator;
    this.mode = mode;
    this.delegate = delegate;
    check(['pair', 'solo', 'delegated', 'guarded', 'many', 'claims'].includes(mode),
      'unknown profile');
    check(Boolean(delegate) === ['guarded', 'many', 'claims'].includes(mode),
      'wrong delegate configuration');
    this.windowSize = mode === 'claims' ? claimWindow : mode === 'many' ? MANY_WINDOW : WINDOW;
    check(1 <= this.windowSize && this.windowSize <= 65536, 'unsupported window');
    this.chain = new Map([[bytesToKey(ZERO), { depth: 0, history: [] }]]);
  }

  plan(template: AnyRecord, miner: string, parent?: Uint8Array): Plan {
    const tip = parent ?? this.tip;
    const entry = this.chain.get(bytesToKey(tip));
    check(entry, 'unknown share parent');
    check(/^[0-9a-f]{64}$/.test(miner), 'noncanonical miner');
    const window = [...entry.history, miner].slice(-this.windowSize);
    const unique = new Set(window).size;
    const joint = this.mode === 'many' || this.mode === 'claims' ||
      (this.mode !== 'solo' && unique === 2);
    const extra: AnyRecord = {};
    if (this.mode === 'claims') extra.round = claimRound(template, tip, miner, this.windowSize);
    else if (this.mode === 'many') check(unique <= 100, 'too many recipients for Many');
    else check(this.mode === 'solo' || unique <= 2, 'shared lab supports two payees');
    const txs = template.transactions ?? [];
    const height = template.height;
    const subsidy = 5_000_000_000n >> BigInt(Math.floor(height / 150));
    const reward = Number(subsidy) + txs.reduce((sum: number, tx: AnyRecord) => sum + tx.fee, 0);
    check(template.coinbasevalue === reward, 'wrong regtest reward');
    check(parseInt(template.bits, 16) === BITS, 'wrong regtest difficulty');
    const amounts = split(window, reward - FEE * (joint ? 1 : unique), this.windowSize);
    const groups = joint ? [amounts] : amounts.map(m => [m]);
    const coins = groups.map(g => this.sdk.call('contract', {
      members: g, operator: this.operator, mode: this.mode, delegate: this.delegate, ...extra,
    }));
    check(coins.reduce((sum, c) => sum + c.amount, 0) === reward, 'unallocated sats');
    const length = this.mode === 'claims' ? uint32LE(this.windowSize) : Uint8Array.of(this.windowSize);
    const target = Buffer.from(SHARE_TARGET.toString(16).padStart(64, '0'), 'hex');
    const tag = concatBytes(Buffer.from(`ark-sv2-lab/v1/${this.mode}`), length, target);
    const commitment = Uint8Array.from(createHash('sha256')
      .update(tag).update(tip).update(hex.decode(miner)).digest());
    const { left, right } = coinbaseParts(template, commitment, coins);
    const path = branch(txs);
    const job: sv2.NewExtendedMiningJob = {
      channel_id: 1, job_id: entry.depth + 1, min_ntime: null, version: template.version,
      version_rolling_allowed: false, merkle_path: path,
      coinbase_tx_prefix: left, coinbase_tx_suffix: right,
    };
    const prev: sv2.SetNewPrevHash = {
      channel_id: 1, job_id: job.job_id,
      prev_hash: Uint8Array.from(Buffer.from(template.previousblockhash, 'hex').reverse()),
      min_ntime: template.curtime, nbits: BITS,
    };
    const offer: Offer = { parent: tip, miner, job: sv2.encode(job), prev: sv2.encode(prev) };
    const txid = display(hash256(concatBytes(left, PREFIX, EXTRA, right)));
    return new Plan(offer, window, groups, coins, txid);
  }

  inspect(template: AnyRecord, offer: Offer, options: { mining?: boolean } = {}): Plan {
    if (options.mining ?? true) check(sameBytes(offer.parent, this.tip), 'not best share tip');
    const plan = this.plan(template, offer.miner, offer.parent);
    check(offerEquals(offer, plan.offer), 'job differs from local template or payout');
    return plan;
  }

  sign(template: AnyRecord, offer: Offer): string {
    const plan = this.inspect(template, offer);
    check(this.mode === 'pair' && plan.groups[0]!.length === 2, 'no pre-signing on this profile');
    return this.sdk.call('sign', plan.input(0));
  }

  verifyExit(plan: Plan, signatures: string[]): string | undefined {
    if (this.mode === 'pair' && plan.groups[0]!.length === 2) {
      return this.sdk.call('verify', { signatures, ...plan.input(0) });
    }
    check(signatures.length === 0, 'unexpected signatures');
    return undefined;
  }

  work(
    template: AnyRecord, offer: Offer, signatures: string[], extra: Uint8Array = EXTRA, start = 0,
  ): Share {
    check(this.sdk.key === offer.miner, 'job credits someone else');
    const plan = this.inspect(template, offer);
    this.verifyExit(plan, signatures);
    check(signatures.length === 0 || sameBytes(extra, EXTRA), 'extranonce breaks signed exit');
    const prev = sv2.decode(offer.prev) as sv2.SetNewPrevHash;
    for (let nonce = start; nonce <= 0xffffffff; nonce++) {
      const msg: sv2.SubmitSharesExtended = {
        channel_id: 1, sequence_number: prev.job_id, job_id: prev.job_id, nonce,
        ntime: prev.min_ntime, version: template.version, extranonce: extra,
      };
      const submit = sv2.encode(msg);
      if (reconstruct(offer, submit).value <= SHARE_TARGET) return { offer, signatures, submit };
    }
    throw new Error('nonce space exhausted');
  }

  accept(template: AnyRecord, share: Share): Work {
    const plan = this.inspect(template, share.offer, { mining: false });
    this.verifyExit(plan, share.signatures);
    const work = reconstruct(share.offer, share.submit);
    if (share.signatures.length) {
      check(display(hash256(work.coinbase)) === plan.txid, 'wrong signed outpoint');
    }
    check(work.value <= SHARE_TARGET, 'insufficient PoW');
    const key = bytesToKey(work.digest);
    check(!this.chain.has(key), 'duplicate share');
    const depth = this.chain.get(bytesToKey(share.offer.parent))!.depth + 1;
    this.chain.set(key, { depth, history: plan.window });
    const tipDepth = this.chain.get(bytesToKey(this.tip))!.depth;
    if (depth > tipDepth || (depth === tipDepth && Buffer.compare(Buffer.from(work.digest), Buffer.from(this.tip)) < 0)) {
      this.tip = work.digest;
    }
    return work;
  }
}
