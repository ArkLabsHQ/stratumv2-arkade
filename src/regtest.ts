import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hex } from '@scure/base';
import {
  ROOT, check, concatBytes, display, hash256, isMain, output, readJson, saveJson, sha256Bytes,
  sleepSync,
} from './util.ts';
import * as sv2 from './sv2.ts';
import { ContractEngine } from './contracts.ts';
import { BLOCK_TARGET, EXTRA, Peer, WINDOW, reconstruct } from './pool.ts';
import type { AnyRecord } from './util.ts';

export const IMAGE = 'btcpayserver/bitcoin:32.1';
export const VM = join(ROOT, '.bin', process.platform === 'win32' ? 'arkvm.exe' : 'arkvm');
export const FAUCET = '0020' + Buffer.from(sha256Bytes(Uint8Array.of(0x51))).toString('hex');
export const BLOCK_FEE = 12_345;
const vmBuildCache = new Set<string>();

export function withCore<T>(fn: (rpc: (method: string, ...args: any[]) => any) => T): T {
  const cid = execFileSync('docker', [
    'run', '--rm', '-d', '--network', 'none', '--entrypoint', 'bitcoind',
    IMAGE, '-regtest', '-datadir=/tmp', '-listen=0', '-disablewallet', '-printtoconsole',
  ], { encoding: 'utf8' }).trim();
  const rpc = (method: string, ...args: any[]): any => {
    const params = args.map(x => typeof x === 'string' ? x : JSON.stringify(x));
    const reply = execFileSync('docker', [
      'exec', cid, 'bitcoin-cli', '-regtest', '-datadir=/tmp',
      '-rpcwait', '-rpcwaittimeout=15', method, ...params,
    ], { encoding: 'utf8', timeout: 35_000 }).trim();
    return reply.startsWith('{') || reply.startsWith('[') ? JSON.parse(reply) : reply;
  };
  try {
    check(rpc('getblockchaininfo').chain === 'regtest', 'expected isolated regtest');
    return fn(rpc);
  } finally {
    spawnSync('docker', ['stop', cid], { stdio: 'ignore' });
  }
}

export function generate(rpc: any, n: number): any {
  return n ? rpc('generatetodescriptor', n, 'raw(' + FAUCET + ')') : [];
}

export function addFee(rpc: any, block: string): string {
  const first = rpc('getblock', block).tx[0];
  const prev = Uint8Array.from(Buffer.from(first, 'hex').reverse());
  const raw = concatBytes(
    Uint8Array.from(Buffer.from('02000000000101', 'hex')), prev,
    Uint8Array.from(Buffer.from('00ffffffff01', 'hex')),
    output(5_000_000_000 - BLOCK_FEE, Uint8Array.from(Buffer.from(FAUCET, 'hex'))),
    Uint8Array.from(Buffer.from('01015100000000', 'hex')),
  );
  return rpc('sendrawtransaction', Buffer.from(raw).toString('hex'));
}

export function vmChecks(coin: AnyRecord, txid: string, index: number, proof: string, missing: string): AnyRecord {
  check(proof && missing, 'missing registration PSBT');
  const req: AnyRecord = {};
  for (const key of ['script', 'coin', 'amount', 'outputs', 'leaf', 'control', 'operator']) req[key] = coin[key];
  req.txid = txid;
  req.vout = index;
  const evaluate = (outputs: AnyRecord[], signed = ''): AnyRecord => {
    const request = { ...req, outputs, proof: signed };
    const reply = execFileSync(VM, { input: JSON.stringify(request), encoding: 'utf8' });
    return JSON.parse(reply);
  };
  const good = req.outputs;
  const bad = structuredClone(good);
  bad[0].amount -= 1;
  if (bad.length === 2) bad[1].amount += 1;
  const redirect = structuredClone(good);
  redirect[0].script = '5120' + req.operator;
  const outcomes: AnyRecord = {
    correct: evaluate(good, proof), missingMiner: evaluate(good, missing),
    oneSat: evaluate(bad), redirect: evaluate(redirect), extraOutput: evaluate([...good, good[0]]),
  };
  check(Object.values(outcomes).map((o: any) => o.accepted).join(',') === 'true,false,false,false,false',
    JSON.stringify(outcomes));
  check(String(outcomes.missingMiner.reason).includes('signature'), JSON.stringify(outcomes));
  return outcomes;
}

export function registerProofs(record: AnyRecord, wallets: ContractEngine[]): void {
  const signers = new Map(wallets.map(s => [s.key!, s]));
  const intents: AnyRecord[] = [];
  for (let j = 0; j < record.groups.length; j++) {
    const group = record.groups[j];
    const coin = record.contracts[j];
    const params: AnyRecord = { members: group, txid: record.txid, vout: j, operator: record.operator };
    const parts = group.map((m: AnyRecord) => signers.get(m.key)!.call('intent', params));
    const proof = wallets[0]!.call('combine', { ...params, parts });
    const missing = wallets[0]!.call('combine', { ...params, parts: parts.slice(0, -1) });
    const vm = vmChecks(coin, record.txid, j, proof, missing);
    intents.push({ proof, missing, vm });
  }
  record.intents = intents;
}

function replaceFirst(raw: string, needle: string, replacement: string): string {
  const at = raw.indexOf(needle);
  check(at >= 0, 'missing bytes to replace');
  return raw.slice(0, at) + replacement + raw.slice(at + needle.length);
}

export function diversionTest(rpc: any, miner: Peer, template: AnyRecord, plan: AnyRecord): AnyRecord {
  const job = sv2.decode(plan.offer.job) as sv2.NewExtendedMiningJob;
  const suffix = Buffer.from(job.coinbase_tx_suffix).toString('hex');
  const redirected = replaceFirst(suffix, plan.coins[0].coin, '5120' + plan.coins[0].operator);
  const bad: sv2.NewExtendedMiningJob = {
    ...job, coinbase_tx_suffix: Uint8Array.from(Buffer.from(redirected, 'hex')),
  };
  const offer = { ...plan.offer, job: sv2.encode(bad) };
  let refusal = '';
  try {
    miner.inspect(template, offer);
  } catch (e: any) {
    refusal = e.message;
    check(refusal.includes('differs'), refusal);
  }
  check(refusal, 'miner accepted diverted job');
  const submit = sv2.encode({
    channel_id: 1, sequence_number: 0, job_id: job.job_id, nonce: 0,
    ntime: template.curtime, version: job.version, extranonce: EXTRA,
  });
  const candidate = reconstruct(offer, submit).block(template);
  const response = rpc('getblocktemplate', {
    mode: 'proposal', rules: ['segwit'], data: Buffer.from(candidate).toString('hex'),
  });
  check(!response, 'unexpected proposal error: ' + response);
  return { job: Buffer.from(offer.job).toString('hex'), miner: refusal, coreProposal: 'valid without PoW check' };
}

export function mineProfile(
  rpc: any, keys: ContractEngine[], operator: string, profile: string,
  source: string, folder: string,
): AnyRecord {
  const peers = new Map(keys.map(s => [s.key!, new Peer(s, operator, profile)]));
  const [alice, bob] = peers.values();
  const log: AnyRecord[] = [];
  let feeTx: string | undefined;
  let diversion: AnyRecord | undefined;
  for (let i = 0; i < 32; i++) {
    if (i === WINDOW - 1) feeTx = addFee(rpc, source);
    let template: AnyRecord;
    const deadline = Date.now() + 20_000;
    while (true) {
      template = rpc('getblocktemplate', { rules: ['segwit'] });
      if (!feeTx || (template.transactions ?? []).some((x: AnyRecord) => x.txid === feeTx)) break;
      check(Date.now() < deadline, 'fee transaction absent from fresh Core template');
      sleepSync(500);
    }
    const miner = [alice!, alice!, bob!, alice!][i % WINDOW]!;
    const plan = miner.plan(template, miner.sdk.key!);
    const offer = plan.offer;
    if (feeTx && !diversion) diversion = diversionTest(rpc, miner, template, plan);
    const joint = plan.groups[0]!.length === 2;
    const sigs: string[] = joint ? plan.groups[0]!.map(m => peers.get(m.key)!.sign(template, offer)) : [];
    const paths: string[] = [];
    if (joint) {
      for (const [label, peer] of [['alice', alice!], ['bob', bob!]] as const) {
        const checked = peer.inspect(template, offer);
        const raw = peer.verifyExit(checked, sigs);
        const path = join(folder, label, plan.txid + '.json');
        saveJson(path, { txid: plan.txid, raw, outputs: checked.coins[0]!.fallback });
        paths.push(path);
      }
      check(readFileSync(paths[0]!).equals(readFileSync(paths[1]!)), 'exit mismatch');
    }
    const extra = joint ? EXTRA : Uint8Array.from(Buffer.from((i + 1).toString(16).padStart(8, '0'), 'hex').reverse());
    const share = miner.work(template, offer, sigs, extra);
    const work = alice!.accept(template, share);
    const bobWork = bob!.accept(template, share);
    check(Buffer.from(bobWork.header).equals(Buffer.from(work.header)) &&
      Buffer.from(alice!.tip).equals(Buffer.from(bob!.tip)), 'peer disagreement');
    const txid = display(hash256(work.coinbase));
    const won = work.value <= BLOCK_TARGET;
    log.push({
      parent: display(offer.parent), miner: offer.miner,
      job: Buffer.from(offer.job).toString('hex'), prev: Buffer.from(offer.prev).toString('hex'),
      submit: Buffer.from(share.submit).toString('hex'), signatures: sigs,
      header: Buffer.from(work.header).toString('hex'), block: won, txid,
      height: template.height, template,
    });
    console.log(profile, i + 1, won ? 'block' : 'share', template.height, txid.slice(0, 12));
    if (!won) continue;
    check(!rpc('submitblock', Buffer.from(work.block(template)).toString('hex')), 'block refused');
    check(rpc('getbestblockhash') === display(work.digest), 'unexpected Bitcoin tip');
    if (!feeTx) continue;
    check(template.transactions.length === 1 && template.transactions[0].txid === feeTx &&
      template.transactions[0].fee === BLOCK_FEE, 'fee transaction missing');
    check(new Set(plan.window).size === 2, 'expected both miners');
    const exits: string[] = [];
    const signatures: string[][] = [];
    for (let j = 0; j < plan.coins.length; j++) {
      const c = plan.coins[j];
      const utxo = rpc('gettxout', txid, j);
      check(utxo.coinbase && Math.round(utxo.value * 100_000_000) === c.amount &&
        utxo.scriptPubKey.hex === c.coin, 'wrong coinbase');
      let raw: string;
      if (joint) {
        raw = readJson(join(paths[0]!)).raw;
        signatures.push(sigs);
      } else {
        const owner = peers.get(plan.groups[j][0].key)!.sdk;
        const params = { ...plan.input(j), txid };
        const signature = owner.call('sign', params);
        signatures.push([signature]);
        raw = owner.call('verify', { signatures: [signature], ...params });
      }
      exits.push(raw);
    }
    return {
      profile, operator, shares: log, window: plan.window, diversion,
      contracts: plan.coins, groups: plan.groups, exitSignatures: signatures,
      exits, height: template.height, txid,
    };
  }
  throw new Error('no fee-paying win in demo');
}

export function checkExits(rpc: any, record: AnyRecord, wallets: ContractEngine[]): void {
  const height = record.height;
  const exits: string[] = record.exits;
  const checks: AnyRecord = {};
  const inspect = (age: number, raw: string): AnyRecord => {
    const delta = height + age - 1 - Number(rpc('getblockcount'));
    check(delta >= 0, 'test heights out of order');
    generate(rpc, delta);
    return rpc('testmempoolaccept', [raw])[0];
  };
  const control = Buffer.from(exits[0]!, 'hex');
  check(Buffer.from(control.subarray(44, 48)).readUInt32LE(0) === 120, 'unexpected sequence offset');
  Buffer.from('ffffffff', 'hex').copy(control, 44);
  for (const age of [99, 100, 119, 120]) {
    if (age <= 100) checks['control' + age] = inspect(age, control.toString('hex'))['reject-reason'];
    const verdict = inspect(age, exits[0]!);
    checks[age] = verdict['reject-reason'] ?? 'allowed';
    check(verdict.allowed === (age === 120), JSON.stringify(verdict));
    if (age === 100) registerProofs(record, wallets);
  }
  check(String(checks.control99).includes('premature') &&
    String(checks.control100).includes('script') &&
    String(checks['100']).includes('non-BIP68-final'), JSON.stringify(checks));
  for (let i = 0; i < exits.length; i++) {
    const raw = exits[i]!;
    const coin = record.contracts[i];
    const expected = coin.fallback;
    const redirected = replaceFirst(raw, expected[0].script, '5120' + record.operator);
    const refused = inspect(120, redirected);
    check(!refused.allowed && String(refused['reject-reason']).includes('script'), JSON.stringify(refused));
    checks.redirect = refused['reject-reason'];
    check(inspect(120, raw).allowed, 'original exit failed');
  }
  const ids = exits.map(raw => rpc('sendrawtransaction', raw));
  generate(rpc, 1);
  for (let i = 0; i < ids.length; i++) {
    const c = record.contracts[i];
    for (let j = 0; j < c.fallback.length; j++) {
      const recipient = c.fallback[j];
      const utxo = rpc('gettxout', ids[i], j);
      check(utxo.confirmations === 1 && Math.round(utxo.value * 100_000_000) === recipient.amount &&
        utxo.scriptPubKey.hex === recipient.script, 'exit not paid');
    }
  }
  record.exitTxids = ids;
  record.core = checks;
  console.log(record.profile, 'verified', checks);
}

export function buildVm(): void {
  const mode = process.env.ARKADE_VM_BUILD?.trim().toLowerCase() === 'docker' ? 'docker' : 'auto';
  if (vmBuildCache.has(mode) && existsSync(VM)) return;
  mkdirSync(join(ROOT, '.bin'), { recursive: true });
  if (mode === 'auto') {
    const native = spawnSync('go', ['build', '-C', 'vm', '-o', VM, '.'], {
      cwd: ROOT, stdio: 'inherit',
    });
    if (!native.error && native.status === 0 && existsSync(VM)) {
      vmBuildCache.add(mode);
      return;
    }
    console.warn('Local Go build unavailable; falling back to Docker BuildKit.');
  }
  const goos = process.platform === 'win32' ? 'windows' : process.platform;
  const goarch = process.arch === 'x64' ? 'amd64' : process.arch;
  check((goos === 'windows' || goos === 'linux' || goos === 'darwin') &&
    (goarch === 'amd64' || goarch === 'arm64'),
    `unsupported host platform ${process.platform}/${process.arch}`);
  console.log('Building Arkade VM with Docker BuildKit.');
  const result = spawnSync('docker', [
    'build', '--build-arg', `GOOS=${goos}`, '--build-arg', `GOARCH=${goarch}`,
    '--output', 'type=local,dest=.bin', '-f', 'vm/Dockerfile', 'vm',
  ], {
    cwd: ROOT, stdio: 'inherit', env: { ...process.env, DOCKER_BUILDKIT: '1' },
  });
  if (result.error) throw new Error(`Docker VM build failed to start: ${result.error.message}`);
  check(result.status === 0, `Docker VM build failed with exit ${result.status}`);
  check(existsSync(VM) && statSync(VM).size > 0, `Docker VM build did not produce ${VM}`);
  vmBuildCache.add(mode);
}

export function main(): void {
  buildVm();
  mkdirSync(join(ROOT, 'run'), { recursive: true });
  const folder = mkdtempSync(join(ROOT, 'run', 'tmp'));
  console.log(folder);
  withCore(rpc => {
    const wallets = ['A', 'B', 'O'].map(n => new ContractEngine(n));
    try {
      const blocks = generate(rpc, 105);
      for (const [profile, source] of [['pair', blocks[0]], ['solo', blocks[1]]] as const) {
        const result = mineProfile(rpc, wallets.slice(0, 2), wallets[2]!.key!, profile, source, folder);
        checkExits(rpc, result, wallets.slice(0, 2));
        saveJson(join(folder, profile + '.json'), result);
      }
      console.log('Verified both profiles. Evidence in', folder);
    } finally {
      wallets.forEach(w => w.close());
    }
  });
}

if (isMain(import.meta.url)) main();
