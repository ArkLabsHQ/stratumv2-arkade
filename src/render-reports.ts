import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, isMain, readJson } from './util.ts';

export function renderReports(): void {
  const dashboard = readFileSync(join(ROOT, 'sri-lab', 'dashboard.html'), 'utf8');
  for (const [stateName, outputName] of [
    ['evidence/reserve/state.json', 'docs/reports/reserve.html'],
    ['evidence/pool/state.json', 'docs/reports/pool.html'],
    ['evidence/direct/state.json', 'stratumv2-arkade-report.html'],
    ['evidence/sri/state.json', 'sri-report.html'],
  ] as const) {
    const state = readJson(join(ROOT, stateName));
    const template = state.mode === 'reserve'
      ? readFileSync(join(ROOT, 'sri-lab', 'reserve.html'), 'utf8') : dashboard;
    const html = template.replace('__STATE__', () => JSON.stringify(state).replace(/</g, '\\u003c'));
    writeFileSync(join(ROOT, outputName), html, 'utf8');
  }
}

if (isMain(import.meta.url)) renderReports();
