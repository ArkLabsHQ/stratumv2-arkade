import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ROOT, check, isMain, randomSuffix } from './util.ts';

export const REVISION = '9a48e981f5f55ce1c023e7904b359b648f5835ad';

function capture(cmd: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return execFileSync(cmd, args, {
    encoding: 'utf8', timeout: 60_000, cwd: options.cwd, env: options.env,
  }).trim();
}

function run(cmd: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): void {
  const result = spawnSync(cmd, args, { stdio: 'inherit', cwd: options.cwd, env: options.env });
  if (result.error) throw result.error;
  check(result.status === 0, `${cmd} exited with status ${result.status}`);
}

async function freePorts(keys: string[]): Promise<Record<string, string>> {
  const servers: Array<{ key: string; server: ReturnType<typeof createServer>; port: number }> = [];
  const values: Record<string, string> = {};
  for (const key of keys) {
    const server = createServer();
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const address = server.address();
    check(address && typeof address === 'object', 'unable to allocate loopback port');
    servers.push({ key, server, port: address.port });
  }
  for (const { key, server, port } of servers) {
    values[key] = String(port);
    server.close();
  }
  return values;
}

export async function create(): Promise<string> {
  const runDir = join(ROOT, 'run');
  mkdirSync(runDir, { recursive: true });
  const folder = join(runDir, 'sv2board-' + randomSuffix(8));
  mkdirSync(folder, { recursive: true });
  const defaultRepo = 'C:/Git/arkade-regtest';
  let repo = process.env.ARKADE_REGTEST || defaultRepo;
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    repo = join(folder, 'source');
    run('git', ['clone', '--no-checkout', 'https://github.com/ArkLabsHQ/arkade-regtest.git', repo]);
  }
  const archive = join(folder, 'source.tar');
  run('git', ['-C', repo, 'archive', '--format=tar', '-o', archive, REVISION]);
  run('tar', ['-xf', archive, '-C', folder]);
  check(existsSync(join(folder, 'docker', 'compose.base.yml')), 'missing Arkade regtest compose files');
  for (const service of ['base', 'ark']) {
    const path = join(folder, 'docker', `compose.${service}.yml`);
    const source = readFileSync(path, 'utf8').replace(
      /^(\s*-\s*'?)((?:\$\{[A-Z0-9_]+_PORT:-).+:\d+'?)$/gm,
      (_match, prefix, body) => prefix + '127.0.0.1:' + body,
    );
    writeFileSync(path, source, 'utf8');
  }
  const defaults = readFileSync(join(folder, '.env.defaults'), 'utf8');
  const portKeys = new Set<string>(['MEMPOOL_MOCK_POOLS_PORT']);
  for (const match of defaults.matchAll(/^([A-Z0-9_]+_PORT)=/gm)) portKeys.add(match[1]!);
  const names = basename(folder);
  const env: Record<string, string> = {
    REGTEST_PROJECT: names,
    REGTEST_CONTAINER_PREFIX: names + '-',
    AUTOMINE_INTERVAL: '0',
    ARK_ONCHAIN_INPUT_FEE: '2000.0',
    ARK_OFFCHAIN_OUTPUT_FEE: '0.0',
  };
  for (const service of ['arkd', 'arkd-signer', 'arkd-wallet']) {
    env[service.toUpperCase().replace('-', '_') + '_IMAGE'] = 'ghcr.io/arkade-os/' + service + ':v0.9.27';
  }
  const ports = await freePorts([...portKeys].sort());
  for (const [key, value] of Object.entries(ports)) env[key] = value;
  writeFileSync(join(folder, 'lab.env'),
    Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', 'utf8');
  return folder;
}

export function settings(folder: string): Record<string, string> {
  const resolved = resolve(folder);
  const name = basename(resolved);
  check(dirname(resolved) === join(ROOT, 'run') && /^sv2board-[a-z0-9_]{8}$/.test(name),
    'expected disposable stack directory');
  const values: Record<string, string> = {};
  for (const line of readFileSync(join(resolved, 'lab.env'), 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    const at = line.indexOf('=');
    if (at > 0) values[line.slice(0, at)] = line.slice(at + 1);
  }
  check(values.REGTEST_PROJECT === name && values.REGTEST_CONTAINER_PREFIX === name + '-',
    'wrong project');
  return values;
}

export function stack(folder: string, action: 'start' | 'stop'): void {
  check(action === 'start' || action === 'stop', action);
  const env = { ...process.env, ...settings(folder) };
  run(process.execPath, [
    'regtest.mjs', action, '--profile', 'ark', '--env', join(folder, 'lab.env'),
  ], { cwd: folder, env });
}

if (isMain(import.meta.url)) {
  const path = await create();
  console.log(path);
  stack(path, 'start');
}
