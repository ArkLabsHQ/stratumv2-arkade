import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './util.ts';

function requireTool(command: string, args: string[], hint: string): void {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 20_000 });
  if (result.status !== 0) {
    console.error(hint, result.stderr?.trim() || result.error?.message || '');
    process.exit(1);
  }
}

requireTool('docker', ['info', '--format', '{{.ServerVersion}}'], 'Start Docker with Linux containers and retry.');
requireTool('docker', ['compose', 'version'], 'Install the Docker Compose plugin and retry.');
requireTool('git', ['--version'], 'Install Git to fetch the pinned reference code.');
requireTool('tar', ['--version'], 'Install tar to extract the regtest stack.');
if (!existsSync(join(ROOT, 'node_modules'))) {
  console.log('Installing the locked demo dependencies…');
  const install = spawnSync(process.execPath, [
    process.env.npm_execpath!, 'ci', '--ignore-scripts', '--no-audit', '--no-fund',
  ], { cwd: ROOT, stdio: 'inherit' });
  if (install.status !== 0) process.exit(1);
}
const { run, parseCli } = await import('./sri-demo.ts');
await run(parseCli());
