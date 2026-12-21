import { execFileSync, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ROOT, check, isMain, randomSuffix, sleepSync } from './util.ts';
import { create as createStack } from './stack.ts';
import type { AnyRecord } from './util.ts';

export const APP_REV = '499b92f4b06e2c1f243f9a44dbe4a76a56ac9f45';
export const IMAGE = 'ark-sri-lab:' + APP_REV.slice(0, 8);
export const FAULT = 'ark-sri-drop:' + APP_REV.slice(0, 8);
export const CORE = 'ark-sri-core:31.0';
export const FILES = join(ROOT, 'sri-lab');
export const AUTHORITY = '9auqWEzQDVyd2oe1JVGFLMLHZtCo2FFqZwtKA5gd9xbuEu7PH72';

function capture(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 60_000 }).trim();
}

function run(cmd: string, args: string[], options: { cwd?: string } = {}): void {
  const result = spawnSync(cmd, args, { stdio: 'inherit', cwd: options.cwd });
  if (result.error) throw result.error;
  check(result.status === 0, `${cmd} exited with status ${result.status}`);
}

export function build(direct = false): void {
  mkdirSync(join(ROOT, 'run'), { recursive: true });
  const targets: Array<[string, string]> = [[CORE, 'core']];
  targets.push(direct ? [FAULT, 'ignore'] : [IMAGE, 'sri']);
  for (const [image, name] of targets) {
    const inspect = spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
    if (inspect.status === 0) continue;
    let ctx = FILES;
    if (name === 'sri' || name === 'ignore') {
      ctx = join(ROOT, 'run', 'sri-src-' + randomSuffix(8));
      mkdirSync(ctx, { recursive: true });
      run('git', ['init', '-q', ctx]);
      run('git', ['-C', ctx, 'fetch', '--depth=1',
        'https://github.com/stratum-mining/sv2-apps.git', APP_REV]);
      run('git', ['-C', ctx, 'checkout', '--detach', 'FETCH_HEAD']);
      check(capture('git', ['-C', ctx, 'rev-parse', 'HEAD']) === APP_REV, 'wrong SRI revision');
    }
    const options = name === 'ignore' ? ['--build-context', 'fault=' + FILES] : [];
    run('docker', [
      'build', '--platform', 'linux/amd64', ...options,
      '-f', join(FILES, 'Dockerfile.' + name), '-t', image, ctx,
    ]);
  }
}

export async function createProject(ledger = false): Promise<string> {
  const folder = await createStack();
  const path = join(folder, 'docker', 'compose.base.yml');
  let source = readFileSync(path, 'utf8');
  const base = 'image: ${BITCOIN_IMAGE:-btcpayserver/bitcoin:31.0}';
  check(source.includes(base) && source.includes('        txindex=1'), 'unexpected compose layout');
  source = source.replace(base, 'image: ' + CORE);
  source = source.replace('        txindex=1', '        txindex=1\n        ipcbind=unix');
  if (ledger) {
    appendFileSync(join(folder, 'lab.env'), 'ARKD_VTXO_TREE_EXPIRY=480\n');
    const cidr = `10.${192 + randomInt(32)}.${randomInt(256)}.0/24`;
    source += '\nnetworks:\n  default:\n    ipam:\n      config:\n        - subnet: ' + cidr + '\n';
  }
  writeFileSync(path, source, 'utf8');
  return folder;
}

const KEY = '2Zdzjqd9c7EB4C9FBuqyDNzErruL4DNrJHoL5jhdE6QVArUTR8';
const CERT = '11HpWbvGUzBwSTTVZMX6Dc1bVAupxFfvzkFqWfcQzXwVWWeCFQ6rQTDtrNbv4ncSx11gBb1trRbuhuCuXNptqbQBHnyx4VJKULV9e4AWew';

export function poolConfig(script: string): string {
  return `static_private_key = "${KEY}"
certificate = "${CERT}"
authority_public_key = "${AUTHORITY}"
listen_address = "0.0.0.0:33333"
coinbase_reward_script = "raw(${script})"
server_id = 1
pool_signature = "SRI Arkade Regtest"
shares_per_minute = 6.0
share_batch_size = 1
monitoring_address = "0.0.0.0:9090"
monitoring_cache_refresh_secs = 1
[template_provider_type.BitcoinCoreIpc]
network = "regtest"
data_dir = "/data"
fee_threshold = 100
min_interval = 1
`;
}

export function translatorConfig(host: string, identity: string): string {
  return `downstream_address = "0.0.0.0"
downstream_port = 34255
max_supported_version = 2
min_supported_version = 2
downstream_extranonce2_size = 16
verify_payout = true
aggregate_channels = false
supported_extensions = []
[downstream_difficulty_config]
min_individual_miner_hashrate = 0.01
shares_per_minute = 6.0
enable_vardiff = false
job_keepalive_interval_secs = 0
[[upstreams]]
address = "${host}"
port = 33333
authority_pubkey = "${AUTHORITY}"
user_identity = "${identity}"
`;
}

export class Reference {
  readonly project: string;
  readonly work: string;
  readonly prefix: string;
  readonly containers: Record<string, string> = {};
  ignore: string | null = null;
  pool = '';
  port = 0;
  api = 0;

  constructor(project: string, work: string) {
    this.project = basename(project);
    this.work = work;
    this.prefix = this.project + '-' + basename(work);
    this.pool = this.prefix + '-pool';
  }

  launch(label: string, config: string, ports: number[]): number[] {
    const name = this.prefix + '-' + label;
    const path = join(this.work, label + '.toml');
    writeFileSync(path, config, 'utf8');
    const isPool = label === 'pool';
    const args = [
      'run', '--detach', '--name', name, '--network', this.project + '_default',
      '-v', `${path}:/etc/sri.toml:ro`, '-e', 'RUST_LOG=info', '-e', 'TOKIO_WORKER_THREADS=2',
    ];
    if (isPool) {
      args.push('-v', `${this.project}_bitcoin_datadir:/data:ro`);
      if (this.ignore) args.push('-e', 'SRI_IGNORE_EXTRANONCE=' + this.ignore);
    }
    for (const port of ports) args.push('-p', `127.0.0.1::${port}`);
    const binary = isPool ? 'pool_sv2' : 'translator_sv2';
    const cid = capture('docker', [
      ...args, this.ignore ? FAULT : IMAGE, binary, '-c', '/etc/sri.toml',
    ]);
    this.containers[label] = cid;
    for (let i = 0; i < 30; i++) {
      const data = JSON.parse(capture('docker', ['inspect', cid]))[0];
      if (!data.State.Running) throw new Error(this.logs(label).slice(-1400));
      const bindings = data.NetworkSettings.Ports as AnyRecord;
      if (ports.every(p => bindings[`${p}/tcp`]?.length)) {
        return ports.map(p => Number(bindings[`${p}/tcp`][0].HostPort));
      }
      sleepSync(200);
    }
    throw new Error('no published SRI ports');
  }

  logs(label: string): string {
    const cid = this.containers[label];
    return execFileSync('docker', ['logs', cid!], {
      encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  async startPool(script: string): Promise<void> {
    const [port, api] = this.launch('pool', poolConfig(script), [33333, 9090]);
    this.port = port!;
    this.api = api!;
    for (let i = 0; i < 60; i++) {
      try {
        await this.query('/clients');
        return;
      } catch {
        await new Promise(r => setTimeout(r, 300));
      }
    }
    throw new Error('SRI monitoring not ready: ' + this.logs('pool').slice(-1300));
  }

  async query(suffix: string): Promise<AnyRecord> {
    const reply = await fetch(`http://127.0.0.1:${this.api}/api/v1${suffix}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!reply.ok) throw new Error(`SRI monitoring ${reply.status}`);
    return await reply.json() as AnyRecord;
  }

  async channels(): Promise<AnyRecord[]> {
    const channels: AnyRecord[] = [];
    const clients = await this.query('/clients');
    for (const client of (clients.items ?? []) as AnyRecord[]) {
      const cid = client.client_id;
      let data: AnyRecord;
      try {
        data = await this.query(`/clients/${cid}/channels`);
      } catch {
        continue;
      }
      for (const row of (data.extended_channels ?? []) as AnyRecord[]) {
        channels.push({ ...row, client_id: cid });
      }
    }
    return channels;
  }

  startTranslator(label: string, identity: string): number {
    const [port] = this.launch(label, translatorConfig(this.pool, identity), [34255]);
    return port!;
  }

  stop(labels?: string[]): void {
    const which = (labels ?? Object.keys(this.containers)).filter(label => this.containers[label]);
    if (!which.length) return;
    const cids = which.map(l => this.containers[l]!).filter(Boolean);
    try {
      for (const label of which) {
        writeFileSync(join(this.work, label + '.log'), this.logs(label), 'utf8');
      }
    } finally {
      spawnSync('docker', ['rm', '-f', ...cids], { stdio: 'ignore' });
      for (const label of which) delete this.containers[label];
    }
  }
}
