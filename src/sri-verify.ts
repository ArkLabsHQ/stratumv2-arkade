import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ContractEngine } from './contracts.ts';
import { FEE } from './pool.ts';
import { VM, buildVm } from './regtest.ts';
import { ReceiptSigner } from './receipts.ts';
import { APP_REV } from './sri-runtime.ts';
import { inspect } from './sri-miner.ts';
import { KEYS, isRecoveryLedger, verifyRefusals, verifyWinner, winnerJobIndex } from './sri-round.ts';
import { verifyChain } from './sri-chain.ts';
import { auditRecord } from './audit.ts';
import { claimAudit } from './claim-audit.ts';
import { ROOT, check, isMain, readJson } from './util.ts';
import type { AnyRecord } from './util.ts';

function log(folder: string, label: string): string {
  return readFileSync(join(folder, label + '.log'), 'utf8');
}

export function corroborate(folder: string, snapshot: AnyRecord): void {
  corroborateSubmissions(folder, snapshot, isRecoveryLedger(snapshot), false);
}

export function corroborateReserve(folder: string, snapshot: AnyRecord): void {
  check(snapshot.scoring.length === 2 && !snapshot.winner, 'expected two reserve jobs and no block');
  corroborateSubmissions(folder, snapshot, false, true);
}

function corroborateSubmissions(folder: string, snapshot: AnyRecord, recovery: boolean, reserve: boolean): void {
  const pool = log(folder, 'pool');
  check(pool.includes('Bitcoin Core v31 detected over IPC'), 'missing IPC connection');
  if (reserve) check(!pool.includes('Block Found!!!'), 'unexpected solution during reserve demo');
  else check(pool.includes('Propagating solution to the Template Provider.') &&
    pool.includes('Block Found!!!') && pool.includes(snapshot.winner.work.hash), 'missing SRI solution');
  for (const group of reserve ? ['score'] : ['score', 'pay']) {
    for (let i = 0; i < (reserve ? 2 : KEYS.length); i++) {
      check(log(folder, `${group}-${i}`).includes('SetupConnectionSuccess(used_version: 2'),
        'missing SV2 handshake');
    }
  }
  for (const row of reserve ? snapshot.scoring : [...snapshot.scoring, snapshot.winner]) {
    const group = row === snapshot.winner ? 'pay' : 'score';
    const ch = row.channel, sol = row.solution;
    const ignored = Boolean(row.ignored);
    check(ignored === (recovery && row === snapshot.scoring.at(-1)), 'unexpected SV2 acknowledgment status');
    const cid = ch.channel_id;
    const seq = (ch.last_share_sequence_number ?? 0) + (ignored ? 1 : 0);
    const ack = `SubmitSharesSuccess(channel_id=${cid}, last_sequence_number=${seq}, new_submits_accepted_count=1`;
    const workerLog = log(folder, `${group}-${KEYS.indexOf(row.key)}`);
    check(workerLog.includes(ack) !== ignored, 'unexpected SV2 acknowledgment status');
    const submitLine = `SubmitSharesExtended(channel_id=${cid}, sequence_number=${seq}, `;
    const body = `nonce=0x${sol.nonce}, ntime=${parseInt(sol.ntime, 16)}, version=0x${row.job.notify[5]}, extranonce=B032(${sol.extra2})`;
    const poolLines = pool.split(/\r?\n/);
    check(poolLines.some(line => line.includes(submitLine) && line.toLowerCase().includes(body.toLowerCase())),
      'pool log missing matching submission');
    if (ignored) {
      const marker = `SRI_LAB_IGNORED client_id=${ch.client_id} ${submitLine}`;
      check(poolLines.some(line => line.includes(marker) && line.toLowerCase().includes(body.toLowerCase())),
        'missing deliberate drop');
    }
  }
  const drops = (pool.match(/SRI_LAB_IGNORED/g) ?? []).length;
  check(drops === (recovery ? 1 : 0), 'unexpected number of drops');
}

export function auditClaims(folder: string): AnyRecord {
  const results = claimAudit(folder);
  const batch = [...results.requests, { ...results.requests[0], dropParentPacket: true }];
  const raw = spawnSync(VM, ['claims'], {
    input: batch.map(r => JSON.stringify(r)).join('\n') + '\n', encoding: 'utf8',
  });
  if (raw.error) throw raw.error;
  check(raw.status === 0, raw.stderr || 'claims VM failed');
  const entries = raw.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  check(entries.length === batch.length, 'incomplete VM replay');
  for (let i = 0; i < entries.length - 1; i++) {
    check(entries[i].accepted && entries[i].signaturesVerified, `claim ${i} failed: ${JSON.stringify(entries[i])}`);
  }
  const last = entries[entries.length - 1];
  check(!last.accepted && String(last.reason).includes('OP_INSPECTINPUTPACKET'),
    'missing state must fail closed');
  console.log(`${results.requests.length} verified claims with signed checkpoints, empty final balance, ${results.ancestors} ancestors totaling ${results.totalVb} vB from a ${results.leafVb} vB leaf`);
  return results;
}

export function verify(folderInput: string): void {
  const folder = resolve(folderInput);
  check(existsSync(join(folder, 'claim-exit.json')), 'missing exit evidence');
  const snapshot = readJson<AnyRecord>(join(folder, 'sri.json'));
  const record = readJson<AnyRecord>(join(folder, 'claims.json'));
  const ledger = 'ledger' in snapshot;
  const recovery = isRecoveryLedger(snapshot);
  const receipts = readJson<AnyRecord>(join(folder, ledger ? 'ledger.json' : 'receipts.json'));
  check(snapshot.revision === APP_REV, 'unexpected SRI revision');
  check(record.batch.minimum === FEE, 'unexpected boarding fee');
  const failures = record.batch.rejected;
  check(failures.length === 2 && failures.every((x: string) => x.includes('INVALID_INTENT_PROOF')),
    'missing boarding rejection evidence');
  const refused = readJson<AnyRecord>(join(folder, 'redemptions.json')).refused;
  const scenarios = ['redirect payment', 'retain old root', 'redirect remaining balance', 'change amount',
    'signed second vault', 'signed excess claim', 'replay on successor', 'stale proof, valid authorization'];
  check(new Set(refused.map((x: AnyRecord) => x.name)).size === scenarios.length &&
    scenarios.every(name => refused.some((x: AnyRecord) => x.name === name)) &&
    refused.every((x: AnyRecord) => String(x.reason).includes('INVALID_ARK_PSBT')),
  'missing claim rejection evidence');
  const filtered = Object.fromEntries(Object.entries(snapshot)
    .filter(([key]) => !['winner', 'jobs', 'refusals', 'blockHeader'].includes(key)));
  assert.deepEqual(receipts, filtered, 'inconsistent scoring snapshot');
  buildVm();
  if (ledger) {
    const opening = readJson<AnyRecord>(join(folder, 'opening.json'));
    const expectedOpening: AnyRecord = {
      ...Object.fromEntries(Object.entries(receipts).filter(([key]) => !['after', 'seal'].includes(key))),
      scoring: [],
      ledger: {
        ...Object.fromEntries(Object.entries(receipts.ledger).filter(([key]) => key !== 'closed')),
        steps: [],
      },
    };
    assert.deepEqual(opening, expectedOpening, 'ledger funding or opening jobs changed');
    if (recovery) {
      assert.deepEqual(readJson(join(folder, 'ignored.json')), snapshot.scoring[snapshot.scoring.length - 1],
        'wrong omitted share');
    } else {
      check(!existsSync(join(folder, 'ignored.json')), 'unexpected ignored share evidence');
    }
  }
  let recovered = -1;
  let value = 0;
  if (recovery) {
    recovered = record.params.members.findIndex((m: AnyRecord) => m.key === KEYS[2]);
    const payouts = readJson<AnyRecord>(join(folder, 'redemptions.json'));
    check(payouts.order[1] === recovered, 'independent withdrawal must be by the ignored miner');
    value = record.params.members[recovered].amount;
  }
  const verifier = new ContractEngine();
  const signer = new ReceiptSigner(false);
  const p = verifyWinner(snapshot, record, verifier, signer, readJson(join(folder, 'chain.json')));
  const jobs = snapshot.jobs;
  check(jobs.length === KEYS.length, 'wrong winning job');
  assert.deepEqual(snapshot.winner.job, jobs[winnerJobIndex(snapshot)], 'wrong winning job');
  for (const job of jobs) inspect(job, snapshot.template, p.coin.coin);
  const refusals = verifyRefusals(snapshot, p, { job: jobs[0] }, verifier, signer);
  assert.deepEqual(refusals, snapshot.refusals, 'rejection tests disagree');
  corroborate(folder, snapshot);
  verifyChain(folder, snapshot, record);
  console.log(`Verified ${snapshot.scoring.length} scoring shares and one winning job from ${jobs.length} rigs.`);
  auditRecord(record);
  auditClaims(folder);
  if (recovery) {
    console.log(`Rig 03 recovered a dropped share, received ${value.toLocaleString('en-US')} sats and withdrew ${(value - 1000).toLocaleString('en-US')} sats.`);
  } else if (ledger) {
    console.log('All scoring shares were accepted by SRI and credited on Arkade.');
  }
  if (ledger) {
    console.log('Each ledger update and checkpoint has exactly one Arkade operator signature. No Bitcoin accounting transactions.');
  }
  console.log('Verified the boarding spend, claims and independent withdrawal.');
}

if (isMain(import.meta.url)) {
  verify(process.argv[2] || join(ROOT, 'evidence', 'sri'));
}
