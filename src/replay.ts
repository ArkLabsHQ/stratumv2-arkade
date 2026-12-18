import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ContractEngine } from './contracts.ts';
import { BLOCK_TARGET, Peer, claimRound } from './pool.ts';
import type { Work } from './pool.ts';
import { VM, buildVm, vmChecks } from './regtest.ts';
import { auditRecord } from './audit.ts';
import { manyAudit } from './manyaudit.ts';
import { auditClaims } from './sri-verify.ts';
import {
  ROOT, ZERO, bytesFromHex, check, concatBytes, display, hash256, isMain, readJson,
  sha256Bytes, uint64LE,
} from './util.ts';
import type { AnyRecord } from './util.ts';

function verifyManyPolicy(coin: AnyRecord, txid: string): void {
  const outputs = coin.outputs;
  let h: Uint8Array = Uint8Array.from(Buffer.from(
    requireDigest('sv2/arkade/payouts/v1'), 'hex'));
  for (const o of outputs) {
    const script = bytesFromHex(o.script);
    check(script[0] === 0x51 && script[1] === 0x20 && script.length === 34, 'wrong witness program');
    h = sha256Bytes(concatBytes(h, script.slice(2), uint64LE(o.amount)));
  }
  check(Buffer.from(h).toString('hex') === coin.payoutHash, 'wrong payout digest');
  const req: AnyRecord = {};
  for (const key of ['script', 'coin', 'amount', 'leaf', 'control', 'operator']) req[key] = coin[key];
  const transfer = structuredClone(outputs);
  transfer[0].amount -= 1;
  transfer[transfer.length - 1].amount += 1;
  const redirect = structuredClone(outputs);
  redirect[redirect.length - 1].script = '5120' + coin.operator;
  const variants: Array<[string, AnyRecord[]]> = [
    ['exact', outputs], ['transfer', transfer], ['redirect', redirect],
    ['omit', outputs.slice(0, -1)], ['duplicate', [...outputs, outputs[0]]],
    ['reorder', [...outputs].reverse()],
  ];
  for (const [name, pays] of variants) {
    const data = { ...req, outputs: pays, txid, vout: 0 };
    const raw = spawnSync(VM, [], { input: JSON.stringify(data), encoding: 'utf8' });
    if (raw.error) throw raw.error;
    check(raw.status === 0, raw.stderr || 'Arkade VM failed');
    const outcome = JSON.parse(raw.stdout);
    check(outcome.accepted === (name === 'exact'), 'unexpected VM result for ' + name);
  }
  console.log('Arkade VM accepted the exact vector and refused five mutations');
}

function requireDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function checkTemplate(t: AnyRecord, verifier: ContractEngine): void {
  const wtxids: Uint8Array[] = [];
  for (const tx of t.transactions) {
    check(verifier.call('txid', { raw: tx.data }) === tx.txid, 'incorrect transaction ID');
    const wtxid = hash256(bytesFromHex(tx.data));
    check(display(wtxid) === tx.hash, 'incorrect witness transaction ID');
    wtxids.push(wtxid);
  }
  let layer: Uint8Array[] = [ZERO, ...wtxids];
  while (layer.length > 1) {
    if (layer.length % 2) layer.push(layer[layer.length - 1]!);
    const next: Uint8Array[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      next.push(hash256(concatBytes(layer[i]!, layer[i + 1]!)));
    }
    layer = next;
  }
  check('6a24aa21a9ed' + Buffer.from(hash256(concatBytes(layer[0]!, ZERO))).toString('hex') ===
    t.default_witness_commitment, 'incorrect witness commitment');
}

export function replay(record: AnyRecord, verifier: ContractEngine, recovery?: AnyRecord): void {
  const offline = 'mode' in record;
  let peer: Peer;
  if (offline) {
    const mode = record.mode;
    const delegate = ['guarded', 'many', 'claims'].includes(mode) ? record.info.delegate : null;
    peer = new Peer(verifier, record.info.operator, mode, delegate, record.window.length);
  } else {
    peer = new Peer(verifier, record.operator, record.profile);
  }
  let anchor: [number, string] | undefined;
  let diversionChecked = false;
  let lastRow: AnyRecord | undefined;
  let lastTemplate: AnyRecord | undefined;
  let lastOffer: AnyRecord | undefined;
  let lastWork: Work | undefined;
  let lastPlan: AnyRecord | undefined;
  for (const row of record.shares) {
    const t = row.template;
    checkTemplate(t, verifier);
    if (anchor) check(t.height === anchor[0] && t.previousblockhash === anchor[1],
      'discontinuous Bitcoin template');
    const offer = {
      parent: Uint8Array.from(bytesFromHex(row.parent).reverse()), miner: row.miner,
      job: bytesFromHex(row.job), prev: bytesFromHex(row.prev),
    };
    const p = peer.inspect(t, offer);
    if (!offline && t.transactions.length && !diversionChecked) {
      const bad = { ...offer, job: bytesFromHex(record.diversion.job) };
      let refused = false;
      try {
        peer.inspect(t, bad);
      } catch (e: any) {
        check(e.message === record.diversion.miner, 'unexpected refusal');
        diversionChecked = true;
        refused = true;
      }
      if (!refused) throw new Error('diversion accepted');
    }
    const share = {
      offer, signatures: row.signatures ?? [], submit: bytesFromHex(row.submit),
    };
    const work = peer.accept(t, share);
    check(Buffer.from(work.header).toString('hex') === row.header, 'header mismatch');
    check(display(hash256(work.coinbase)) === row.txid, 'wrong coinbase');
    check((work.value <= BLOCK_TARGET) === row.block, 'target mismatch');
    anchor = row.block ? [t.height + 1, display(work.digest)] : [t.height, t.previousblockhash];
    lastRow = row;
    lastTemplate = t;
    lastOffer = offer;
    lastWork = work;
    lastPlan = p;
  }
  if (!lastRow || !lastTemplate || !lastOffer || !lastWork || !lastPlan) {
    throw new Error('missing shares');
  }
  check((offline || diversionChecked) && lastRow.block && lastRow.txid === record.txid &&
    lastTemplate.height === record.height, 'missing winning block');
  if (offline) {
    assert.deepEqual(lastPlan.window, record.window, 'wrong offline settlement');
    assert.deepEqual(lastPlan.coins[0], record.coin, 'wrong offline settlement');
    assert.equal(display(lastWork.digest), record.blockhash, 'wrong offline settlement');
    const expected: AnyRecord = {
      operator: peer.operator, delegate: ['guarded', 'many', 'claims'].includes(record.mode) ?
        record.info.delegate : null, mode: record.mode, members: lastPlan.groups[0],
    };
    if (record.mode === 'claims') {
      expected.round = claimRound(lastTemplate, lastOffer.parent, lastOffer.miner, peer.windowSize);
    }
    assert.deepEqual(expected, record.params, 'wrong offline settlement');
    if (record.mode === 'many') {
      check(lastPlan.window.length === peer.windowSize && lastPlan.groups[0].length === 100,
        'expected full 100-miner window');
      check(recovery && recovery.payouts.length === 2, 'missing independent exits');
      verifyManyPolicy(record.coin, record.txid);
      console.log(record.shares.length, 'verified shares and 100 distinct rewarded miners');
      manyAudit(record, recovery);
    } else {
      auditRecord(record, recovery);
    }
    return;
  }
  assert.deepEqual(lastPlan.window, record.window, 'wrong payout vector');
  assert.deepEqual(lastPlan.coins, record.contracts, 'wrong payout vector');
  assert.deepEqual(lastPlan.groups, record.groups, 'wrong payout vector');
  for (let j = 0; j < lastPlan.coins.length; j++) {
    const coin = lastPlan.coins[j], sigs = record.exitSignatures[j], raw = record.exits[j];
    const txid = record.exitTxids[j], intent = record.intents[j];
    if (lastPlan.groups[j].length === 2) assert.deepEqual(sigs, lastRow.signatures, 'different pre-signed exit');
    const params = { ...lastPlan.input(j), txid: lastRow.txid };
    check(verifier.call('verify', { signatures: sigs, ...params }) === raw, 'exit mismatch');
    check(verifier.call('txid', { raw }) === txid, 'exit txid mismatch');
    const vm = vmChecks(coin, lastRow.txid, j, intent.proof, intent.missing);
    assert.deepEqual(vm, intent.vm, 'intent mismatch');
  }
  console.log(record.profile, record.shares.length, 'verified shares, payout in sats',
    lastPlan.groups.flat().map((m: AnyRecord) => m.amount));
}

if (isMain(import.meta.url)) {
  const directory = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, 'evidence');
  const legacy = existsSync(join(directory, 'pair.json'));
  const offline = existsSync(join(directory, 'delegated.json'));
  const many = existsSync(join(directory, 'many.json'));
  const claims = existsSync(join(directory, 'claims.json'));
  check(legacy || offline || many || claims, 'missing evidence');
  if (legacy || many || claims) buildVm();
  const verifier = new ContractEngine();
  if (claims) {
    const data = readJson(join(directory, 'claims.json'));
    check(data.mode === 'claims', 'wrong claim profile');
    replay(data, verifier);
    auditClaims(directory);
  }
  if (many) {
    const data = readJson(join(directory, 'many.json'));
    check(data.mode === 'many', 'wrong multi-miner profile');
    replay(data, verifier, readJson(join(directory, 'many-recovery.json')));
  }
  if (legacy) {
    for (const mode of ['pair', 'solo']) {
      const data = readJson(join(directory, mode + '.json'));
      check(data.profile === mode, 'wrong profile');
      replay(data, verifier);
    }
  }
  if (offline) {
    for (const mode of ['delegated', 'guarded']) {
      const data = readJson(join(directory, mode + '.json'));
      check(data.mode === mode, 'unexpected mode');
      replay(data, verifier, mode === 'guarded' ?
        readJson(join(directory, 'guarded-recovery.json')) : undefined);
    }
  }
}
