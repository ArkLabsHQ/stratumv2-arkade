import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { authorize } from './authorize.ts';
import { exitSecond } from './claim-demo.ts';
import { Lab } from './offline.ts';
import { FEE } from './pool.ts';
import { buildVm } from './regtest.ts';
import { redeem } from './redeem.ts';
import { captureChain } from './sri-chain.ts';
import { build, createProject, APP_REV, FILES } from './sri-runtime.ts';
import { KEYS, NAMES } from './sri-round.ts';
import { runRound, type PoolMode } from './sri-pool.ts';
import { runReserve } from './reserve.ts';
import { verifyReserve } from './reserve-verify.ts';
import { corroborateReserve, verify } from './sri-verify.ts';
import { settings, stack } from './stack.ts';
import { check, isMain, readJson, saveJson } from './util.ts';
import type { AnyRecord } from './util.ts';

type DemoOptions = { mode: PoolMode | 'reserve'; noBrowser: boolean; work: number[] };

type Report = (phase: string, detail: string, data?: AnyRecord) => void;

class Dashboard {
  readonly html: string;
  state: AnyRecord;
  private server?: Worker;
  url = '';

  constructor(args: DemoOptions) {
    const reserve = args.mode === 'reserve';
    this.html = readFileSync(join(FILES, reserve ? 'reserve.html' : 'dashboard.html'), 'utf8');
    this.state = {
      phase: 'starting',
      mode: args.mode,
      slots: args.work.reduce((total, n) => total + n, 0),
      detail: 'Preparing the local Bitcoin and Arkade services.',
      version: APP_REV.slice(0, 8),
      pool: '',
      translator: '',
      height: null,
      tip: null,
      reward: null,
      fee: reserve ? 0 : FEE,
      root: '',
      coinbase: '',
      batch: '',
      events: [],
      checks: [],
      rows: NAMES.slice(0, args.work.length).map((name, i) => ({
        name, key: KEYS[i], shares: 0, amount: null, claim: '',
      })),
    };
  }

  async start(): Promise<void> {
    this.server = new Worker(new URL('./dashboard-server.ts', import.meta.url), {
      workerData: { html: this.html, state: this.state },
    });
    [this.url] = await once(this.server, 'message');
  }

  render(): string {
    return this.html.replace('__STATE__', () => JSON.stringify(this.state).replace(/</g, '\\u003c'));
  }

  update(phase: string, detail: string, data: AnyRecord = {}): void {
    const { members, credit, passed, claim, ...rest } = data;
    const s = structuredClone(this.state);
    Object.assign(s, { phase, detail }, rest);
    s.events.push(detail);
    if (credit !== undefined) s.rows[credit].shares += 1;
    if (members) {
      const amounts = new Map(members.map((m: AnyRecord) => [m.key, m.amount]));
      for (const row of s.rows) {
        if (amounts.has(row.key)) row.amount = amounts.get(row.key);
      }
    }
    if (claim) {
      const index = KEYS.indexOf(claim[0]);
      if (index >= 0) s.rows[index].claim = claim[1];
    }
    if (passed) s.checks.push({ name: passed, pass: true });
    this.state = s;
    this.server?.postMessage(s);
    console.log(phase, detail);
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.postMessage(null);
    await once(this.server, 'exit');
    this.server = undefined;
  }
}

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => console.log('Open the dashboard at', url));
    child.unref();
  } catch {}
}

async function settle(lab: Lab, record: AnyRecord, report: Report, direct = false): Promise<void> {
  const height = record.height;
  for (const depth of [25, 50, 75, 99, 100]) {
    await lab.advance(height + depth);
    const tip = Number(lab.rpc('getblockcount'));
    report('maturing', `${tip - height} blocks mined since the reward.`, { tip });
  }
  report('boarding', 'Coinbase mature. Boarding one contract VTXO.', { passed: 'Coinbase maturity' });
  await lab.settle(record);
  const batchTip = Number(lab.rpc('getblockcount'));
  report('claiming', 'The signed batch created one claim balance.', {
    batch: record.batch.commitment, batchHeight: batchTip, tip: batchTip,
    passed: 'Signed batch and payout root',
  });
  const members = record.params.members;
  let first = 0;
  for (let i = 1; i < members.length; i++) if (members[i].amount < members[first].amount) first = i;
  let order: number[] = [first, ...members.map((_m: AnyRecord, i: number) => i).filter((i: number) => i !== first)];
  if (direct) {
    const recovered = members.findIndex((m: AnyRecord) => m.key === KEYS[2]);
    first = order.find(i => i !== recovered)!;
    order = [first, recovered, ...order.filter(i => i !== first && i !== recovered)];
  }
  const tickets = authorize(record, first);
  saveJson(join(lab.folder, 'tickets.json'), tickets);
  await redeem(lab.folder, lab.url, order);
  const redemptions = readJson<AnyRecord>(join(lab.folder, 'redemptions.json'));
  for (const step of redemptions.steps) {
    const member = record.params.members[step.index];
    const name = NAMES[KEYS.indexOf(member.key)];
    report('claiming', `${name} received ${member.amount.toLocaleString('en-US')} sats in a miner-owned VTXO.`, {
      claim: [member.key, step.txid],
    });
  }
  report('claiming', 'The miners have their payouts. One miner is withdrawing to Bitcoin.', {
    passed: 'Replay and diversion refused',
  });
  exitSecond(lab);
  const withdrawal = readJson<AnyRecord>(join(lab.folder, 'claim-exit.json')).payout.txid;
  const name = NAMES[KEYS.indexOf(members[order[1]!].key)];
  report('claiming', `Bitcoin Core confirmed the withdrawal by ${name}.`, {
    withdrawal, withdrawnBy: name, tip: Number(lab.rpc('getblockcount')),
    passed: 'Independent withdrawal',
  });
}

export async function run(args: DemoOptions): Promise<void> {
  const page = new Dashboard(args);
  await page.start();
  console.log('Local dashboard', page.url);
  if (!args.noBrowser) openBrowser(page.url);
  let folder: string | undefined;
  try {
    page.update('starting', 'Preparing Bitcoin Core and the pinned Stratum reference applications.');
    build(args.mode === 'direct');
    page.update('starting', 'Building the Arkade Script verifier.');
    buildVm();
    folder = await createProject(args.mode !== 'receipts');
    page.update('starting', 'Starting the isolated Bitcoin Core and Arkade operator.');
    stack(folder, 'start');
    const lab = await Lab.open(folder);
    page.update('starting', 'Funding the regtest operator and synchronizing the indexer.');
    await lab.advance(300);
    if (args.mode === 'reserve') {
      const record = await runReserve(lab, folder, page.update.bind(page));
      corroborateReserve(lab.folder, record);
      verifyReserve(record);
      page.update('complete', 'Both miners received 1,000 sats. The reserve holds 18,000 sats.', {
        passed: 'Independent transcript replay',
      });
    } else {
      const record = await runRound(lab, folder, args.work, page.update.bind(page), args.mode);
      await settle(lab, record, page.update.bind(page), args.mode === 'direct');
      await captureChain(lab.folder, Number(settings(folder).BITCOIN_RPC_PORT));
      page.update('claiming', 'Checking the saved jobs, share proofs and payments against Bitcoin and Arkade.');
      verify(lab.folder);
      page.update('complete',
        `All three miners claimed their payouts. ${page.state.withdrawnBy} also withdrew on Bitcoin regtest.`,
        { passed: 'Independent transcript replay' });
    }
    saveJson(join(lab.folder, 'state.json'), page.state);
    const report = join(lab.folder, 'report.html');
    writeFileSync(report, page.render(), 'utf8');
    console.log('Saved report', report);
    if (args.mode === 'reserve') console.log('Verify with node src/reserve-verify.ts', join(lab.folder, 'reserve.json'));
    else console.log('Verify with node src/sri-verify.ts', lab.folder);
  } catch (err: any) {
    page.update('error', String(err.message).slice(0, 280));
    throw err;
  } finally {
    try {
      if (folder) stack(folder, 'stop');
    } finally {
      await sleep(2200);
      await page.close();
    }
  }
}

export function parseCli(): DemoOptions {
  let receipts = false;
  let dropShare = false;
  let reserve = false;
  let noBrowser = false;
  let work = [3, 2, 1];
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--drop-share') dropShare = true;
    else if (args[i] === '--reserve') reserve = true;
    else if (args[i] === '--receipts') receipts = true;
    else if (args[i] === '--no-browser') noBrowser = true;
    else if (args[i] === '--work') {
      const values = args.slice(i + 1, i + 4).map(Number);
      check(values.length === 3 && values.every(n => Number.isInteger(n) && 1 <= n && n <= 32),
        'use 1 to 32 shares per rig');
      work = values;
      i += 3;
    } else {
      throw new Error('unknown argument: ' + args[i]);
    }
  }
  check([receipts, dropShare, reserve].filter(Boolean).length <= 1, 'choose one payout experiment');
  if (reserve) {
    check(!args.includes('--work'), 'the reserve demo uses one fixed job per rig');
    return { mode: 'reserve', noBrowser, work: [1, 1] };
  }
  return { mode: dropShare ? 'direct' : receipts ? 'receipts' : 'ledger', noBrowser, work };
}

if (isMain(import.meta.url)) {
  await run(parseCli());
}
