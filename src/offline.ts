import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { hex } from '@scure/base';
import { ContractEngine } from './contracts.ts';
import { indexed, operatorInfo, settle as settleBoard } from './board.ts';
import { BLOCK_TARGET, FEE, Peer, WINDOW } from './pool.ts';
import { buildVm, checkExits } from './regtest.ts';
import { create, settings, stack } from './stack.ts';
import {
  ROOT, check, concatBytes, display, hash256, isMain, output, readJson, saveJson, uint32LE,
} from './util.ts';
import type { AnyRecord } from './util.ts';

export const PAYEES = [
  '6066ad1fa1091abf1b9b616d0bc6d884adfd381042feecb99c881dda6ebdbca1',
  '8a0cc968fa25555763338dc9b5fd390f6846838e21a3a9c0fcf619d01dced70f',
];

export class Lab {
  readonly project: string;
  readonly node: string;
  readonly url: string;
  readonly explorer: string;
  readonly folder: string;
  info!: AnyRecord;

  private constructor(path: string) {
    const env = settings(path);
    this.project = basename(path);
    this.node = env.REGTEST_CONTAINER_PREFIX + 'bitcoin';
    this.url = 'http://127.0.0.1:' + env.ARKD_PORT;
    this.explorer = 'http://127.0.0.1:' + env.MEMPOOL_WEB_PORT + '/api';
    this.folder = mkdtempSync(join(ROOT, 'run', 'offline-'));
  }

  static async open(path: string): Promise<Lab> {
    const lab = new Lab(path);
    lab.info = await operatorInfo(lab.url);
    check(lab.rpc('getblockchaininfo').chain === 'regtest', 'wrong network');
    console.log(lab.folder, lab.info);
    return lab;
  }

  rpc(method: string, ...args: any[]): any {
    const params = args.map(x => typeof x === 'string' ? x : JSON.stringify(x));
    const reply = spawnSync('docker', [
      'exec', this.node, 'bitcoin-cli', '-regtest', '-rpcuser=admin1', '-rpcpassword=123',
      method, ...params,
    ], { encoding: 'utf8', timeout: 60_000, cwd: ROOT });
    if (reply.error) throw reply.error;
    check(reply.status === 0, reply.stderr || `bitcoin-cli ${method} failed`);
    const text = reply.stdout.trim();
    return text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text;
  }

  mine(mode: string): AnyRecord {
    const delegate = mode === 'guarded' ? this.info.delegate : null;
    const operator = this.info.operator;
    const log: AnyRecord[] = [];
    const peers: Peer[] = [];
    for (const key of [...PAYEES, undefined]) {
      const publicEngine = new ContractEngine();
      publicEngine.key = key;
      peers.push(new Peer(publicEngine, operator, mode, delegate));
    }
    for (let i = 0; i < 50; i++) {
      const template = this.rpc('getblocktemplate', { rules: ['segwit'] });
      const miner = peers[[0, 0, 1, 0][i % WINDOW]!]!;
      const plan = miner.plan(template, miner.sdk.key!);
      const offer = plan.offer;
      for (const peer of peers) peer.inspect(template, offer);
      const share = miner.work(template, offer, [], uint32LE(i + 1));
      const work = miner.accept(template, share);
      for (const peer of peers) {
        if (peer === miner) continue;
        const other = peer.accept(template, share);
        check(Buffer.from(other.header).equals(Buffer.from(work.header)) &&
          Buffer.from(peer.tip).equals(Buffer.from(miner.tip)), 'divergent peers');
      }
      const won = work.value <= BLOCK_TARGET;
      const txid = display(hash256(work.coinbase));
      log.push({
        parent: display(offer.parent), miner: offer.miner,
        job: Buffer.from(offer.job).toString('hex'), prev: Buffer.from(offer.prev).toString('hex'),
        submit: Buffer.from(share.submit).toString('hex'),
        header: Buffer.from(work.header).toString('hex'), template, block: won, txid,
      });
      console.log(mode, i + 1, template.height, won ? 'block' : 'share', txid.slice(0, 12));
      if (!won) continue;
      check(!this.rpc('submitblock', Buffer.from(work.block(template)).toString('hex')), 'block refused');
      check(this.rpc('getbestblockhash') === display(work.digest), 'unexpected best block');
      if (i + 1 < WINDOW) continue;
      check(plan.coins.length === 1 && plan.groups[0]!.length === 2, 'expected one shared coin');
      return {
        mode, info: this.info, shares: log, txid, height: template.height,
        window: plan.window, coin: plan.coins[0], blockhash: display(work.digest),
        params: { operator, mode, delegate, members: plan.groups[0] },
      };
    }
    throw new Error('no winner in lab');
  }

  async advance(height: number): Promise<void> {
    const count = height - Number(this.rpc('getblockcount'));
    if (count > 0) this.rpc('-generate', count);
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      try {
        const reply = await fetch(this.explorer + '/blocks/tip/height', {
          signal: AbortSignal.timeout(6000),
        });
        if (Number(await reply.text()) >= height) return;
      } catch {}
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('explorer has not synced');
  }

  async settle(record: AnyRecord): Promise<void> {
    const { coin, txid, mode } = record;
    await this.advance(record.height + 100);
    const status = this.rpc('gettxout', txid, 0);
    check(status.coinbase && status.confirmations >= 101, 'need mature coinbase');
    check(status.scriptPubKey.hex === coin.coin &&
      Math.round(status.value * 100_000_000) === coin.amount, 'wrong coin');
    console.log('Boarding', mode, txid, status.confirmations);
    const batch = await settleBoard({
      url: this.url, params: record.params, coin, txid, vout: 0,
      backup: join(this.folder, mode + '-tree.json'),
    });
    saveJson(join(this.folder, mode + '-batch.json'), batch);
    const commitment = batch.commitment;
    console.log('Batch', commitment);
    const block = this.rpc('-generate', 1).blocks[0];
    const tx = this.rpc('getrawtransaction', commitment, true, block);
    const spends = tx.vin.filter((x: AnyRecord) => x.txid === txid && x.vout === 0);
    check(spends.length === 1 && Number(tx.confirmations) >= 1, 'batch did not spend the coinbase');
    const witness = spends[0].txinwitness;
    check(witness.length >= 2 && witness[witness.length - 2] === coin.leaf &&
      witness[witness.length - 1] === coin.control, 'wrong board leaf');
    const expectedSigs = ['guarded', 'many', 'claims'].includes(mode) ? 4 : 3;
    check(witness.length === expectedSigs, 'wrong signature count');
    check(!this.rpc('gettxout', txid, 0), 'coinbase not consumed');
    const payouts = await indexed({ url: this.url, coin, saved: batch.saved });
    check(payouts.reduce((sum, v) => sum + v.value, 0) + batch.minimum === coin.amount, 'lost sats');
    const funding = tx.vin.map((x: AnyRecord) => this.rpc('getrawtransaction', x.txid));
    Object.assign(record, {
      batch, confirmedIn: block, commitmentHex: tx.hex, witness, vtxos: payouts, prevTransactions: funding,
    });
    saveJson(join(this.folder, mode + '.json'), record);
    console.log(mode, 'confirmed with', witness.length - 2, 'signature(s)', payouts.map(v => v.value));
  }

  disconnect(): void {
    const names = ['arkd', 'arkd-signer', 'arkd-wallet'].map(n => this.project + '-' + n);
    spawnSync('docker', ['stop', ...names], { stdio: 'ignore' });
    const states = spawnSync('docker', ['inspect', '--format', '{{.State.Running}}', ...names], {
      encoding: 'utf8',
    }).stdout.trim().split(/\s+/);
    check(states.length === 3 && states.every(x => x === 'false'), 'operator still running');
  }

  recover(record: AnyRecord): void {
    const parent = record.batch.saved[0];
    const tx = this.rpc('decoderawtransaction', parent.raw);
    check(tx.vout[tx.vout.length - 1].scriptPubKey.hex === '51024e73', 'expected P2A');
    const anchor = tx.vout.length - 1;
    const sponsor = this.rpc('listunspent', 1, 9_999_999, [], true, { maximumCount: 1 })[0];
    const childParts: Uint8Array[] = [Uint8Array.of(3, 0, 0, 0, 2)];
    for (const [txid, vout] of [[parent.txid, anchor], [sponsor.txid, sponsor.vout]] as Array<[string, number]>) {
      childParts.push(Uint8Array.from(Buffer.from(txid, 'hex').reverse()));
      childParts.push(uint32LE(vout));
      childParts.push(Uint8Array.of(0, 0xfd, 0xff, 0xff, 0xff));
    }
    const change = Uint8Array.from(Buffer.from(sponsor.scriptPubKey, 'hex'));
    childParts.push(Uint8Array.of(1));
    childParts.push(output(Math.round(sponsor.amount * 100_000_000) - 5000, change));
    childParts.push(new Uint8Array(4));
    const child = concatBytes(...childParts);
    const signed = this.rpc('signrawtransactionwithwallet', Buffer.from(child).toString('hex'), [
      { txid: parent.txid, vout: anchor, scriptPubKey: '51024e73', amount: 0 },
    ]);
    const pkg = this.rpc('submitpackage', [parent.raw, signed.hex]);
    check(pkg.package_msg === 'success', JSON.stringify(pkg));
    const first = this.rpc('-generate', 1).blocks[0];
    const payouts: AnyRecord[] = [];
    for (const [label, v] of [['A', record.vtxos[0]], ['B', record.vtxos[1]]] as const) {
      const utxo = this.rpc('gettxout', v.txid, v.vout);
      check(utxo.confirmations === 1 && utxo.scriptPubKey.hex === v.script &&
        Math.round(utxo.value * 100_000_000) === v.value, 'unrolled value mismatch');
      const owner = new ContractEngine(label);
      try {
        const payout = owner.call('recover', { operator: record.info.operator, ...v });
        check(this.rpc('testmempoolaccept', [payout.raw])[0]['reject-reason'] === 'non-BIP68-final',
          'CSV should still hold');
        payouts.push(payout);
      } finally {
        owner.close();
      }
    }
    this.rpc('-generate', 4);
    for (const p of payouts) check(this.rpc('sendrawtransaction', p.raw) === p.txid, 'unexpected exit');
    const final = this.rpc('-generate', 1).blocks[0];
    for (const p of payouts) {
      const coin = this.rpc('gettxout', p.txid, 0);
      check(coin.confirmations === 1 && coin.scriptPubKey.hex === p.script &&
        Math.round(coin.value * 100_000_000) === p.amount, 'unconfirmed withdrawal');
    }
    saveJson(join(this.folder, record.mode + '-recovery.json'), {
      mode: record.mode, treeTxid: parent.txid, sponsor: signed.hex,
      package: pkg.package_msg, unrolledIn: first, payouts, confirmedIn: final,
    });
    console.log(record.mode, 'operator down, both withdrawals confirmed', final);
  }
}

export async function runOffline(folder: string): Promise<void> {
  const lab = await Lab.open(folder);
  if (Number(lab.rpc('getblockcount')) < 300) await lab.advance(300);
  let record: AnyRecord | undefined;
  for (const mode of ['delegated', 'guarded']) {
    record = lab.mine(mode);
    saveJson(join(lab.folder, mode + '-winning.json'), record);
    await lab.settle(record);
  }
  lab.disconnect();
  lab.recover(record!);
}

if (isMain(import.meta.url)) {
  if (process.argv[2]) {
    await runOffline(resolve(process.argv[2]));
  } else {
    const folder = await create();
    try {
      stack(folder, 'start');
      await runOffline(folder);
    } finally {
      stack(folder, 'stop');
    }
  }
}
