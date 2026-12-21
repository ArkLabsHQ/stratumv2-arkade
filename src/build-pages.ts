import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { corroborateReserve } from './sri-verify.ts';
import { auditReserve } from './reserve-verify.ts';
import { claimAudit } from './claim-audit.ts';
import { renderReports } from './render-reports.ts';
import { ROOT, check, isMain, readJson } from './util.ts';

const esc = (value: unknown) => String(value ?? '').replace(/[<>&"']/g, ch => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;',
}[ch]!));
const fmt = (value: number) => value.toLocaleString('en-US');

function reportPage(title: string, kicker: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${esc(title)} · stratumv2-arkade</title>
  <link rel="preload" href="../assets/manrope.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="../pool.css">
  <link rel="stylesheet" href="../styles.css">
</head>
<body>
  <header>
    <nav class="wrap" aria-label="Main">
      <a class="brand" href="../index.html">
        <svg viewBox="0 0 36 36" aria-hidden="true">
          <path fill="#4826bd" d="m1 24 17-9 17 9v4l-17 8-17-8Z"/>
          <path fill="#8064ff" d="m1 17 17-9 17 9v4l-17 8-17-8Z"/>
          <path fill="#ff982e" d="M1 10 18 1l17 9v4l-17 8-17-8Z"/>
          <path fill="#ffbe58" d="m1 10 17-9 17 9-17 8Z"/>
        </svg>
        Stratum V2 <span>×</span> Arkade
      </a>
      <a class="source" href="../lab.html#evidence">Back to lab</a>
    </nav>
  </header>
  <main class="wrap report-page">
    <p class="section-kicker">${esc(kicker)}</p>
    <h1>${esc(title)}</h1>
    ${body}
  </main>
  <footer>
    <div class="wrap">
      <strong>Stratum V2 × Arkade</strong>
      <a href="../index.html">Pool demo</a>
      <a href="../lab.html#verify">Verify the results</a>
    </div>
  </footer>
</body>
</html>`;
}

function summaryCards(metrics: Array<[string, string]>): string {
  return `<dl class="report-cards">${metrics.map(([label, value]) =>
    `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`;
}

export function buildPages(): void {
  const docs = join(ROOT, 'docs');
  mkdirSync(join(docs, 'assets'), { recursive: true });
  mkdirSync(join(docs, 'reports'), { recursive: true });
  renderReports();
  // A paused SVG can resume when Chromium reuses an image after a motion preference change.
  const art = readFileSync(join(docs, 'assets', 'pool.svg'), 'utf8');
  const still = art.replace(/  <style id="motion">[\s\S]*?<\/style>\r?\n/, '');
  check(still !== art && !still.includes('animation:'), 'expected static pool artwork');
  writeFileSync(join(docs, 'assets', 'pool-still.svg'), still);
  copyFileSync(join(ROOT, 'evidence', 'direct', 'dashboard.png'),
    join(docs, 'assets', 'dashboard.png'));
  copyFileSync(join(ROOT, 'stratumv2-arkade-report.html'),
    join(docs, 'reports', 'stratumv2-arkade-report.html'));
  copyFileSync(join(ROOT, 'sri-report.html'),
    join(docs, 'reports', 'sri-report.html'));

  const pool = readJson(join(ROOT, 'evidence', 'pool', 'state.json'));
  const run = readJson(join(ROOT, 'evidence', 'pool', 'sri.json'));
  const claimsRun = readJson(join(ROOT, 'evidence', 'pool', 'claims.json'));
  const paid = readJson(join(ROOT, 'evidence', 'pool', 'redemptions.json'));
  check(pool.phase === 'complete' && pool.mode === 'ledger' && !run.scoring.some((row: any) => row.ignored)
    && pool.ledger.poolShares === run.scoring.length && pool.ledger.credits === run.ledger.steps.length
    && pool.ledger.ledgerTx === run.seal && pool.coinbase === claimsRun.txid
    && pool.batch === claimsRun.batch.commitment && pool.reward === run.template.coinbasevalue,
  'pool capture differs from the dashboard');
  for (const row of pool.rows) {
    const index = claimsRun.params.members.findIndex((member: any) => member.key === row.key);
    check(row.shares === run.scoring.filter((share: any) => share.key === row.key).length
      && row.amount === claimsRun.params.members[index].amount
      && row.claim === paid.steps.find((step: any) => step.index === index)?.txid,
    'miner payout differs from the dashboard');
  }
  const reserve = readJson(join(ROOT, 'evidence', 'reserve', 'state.json'));
  const prefund = readJson(join(ROOT, 'evidence', 'reserve', 'reserve.json'));
  corroborateReserve(join(ROOT, 'evidence', 'reserve'), prefund);
  auditReserve(prefund, reserve.root);
  check(reserve.phase === 'complete' && reserve.mode === 'reserve' && reserve.rows.length === 2
    && reserve.funding === prefund.funding.txid && reserve.balance === 18_000 && reserve.extraBitcoinTxs === 0
    && reserve.rows.every((row: any, i: number) => row.shares === 1 && row.amount === 1_000
      && row.claim === prefund.claims[i].txid && row.key === prefund.scoring[i].key),
  'reserve payments differ from the dashboard');
  const direct = readJson(join(ROOT, 'evidence', 'direct', 'state.json'));
  const sri = readJson(join(ROOT, 'evidence', 'sri', 'state.json'));
  const ignored = readJson(join(ROOT, 'evidence', 'direct', 'ignored.json'));
  const many = readJson(join(ROOT, 'evidence', 'many.json'));
  const manyRecovery = readJson(join(ROOT, 'evidence', 'many-recovery.json'));
  const claims = claimAudit(join(ROOT, 'evidence', 'claims'));
  const claimsRecord = readJson(join(ROOT, 'evidence', 'claims', 'claims.json'));
  const contracts = [
    {
      id: 'share-ledger',
      file: 'ShareLedger.ark',
      role: 'Share verification and accounting',
      summary: 'Verifies the 96-slot Merkle path, double-SHA-256 header hash, fixed scoring target, bitmap change, and single credit transition. Each successor preserves the contract script and 20,000-sat balance.',
    },
    {
      id: 'claim-board',
      file: 'ClaimBoard.ark',
      role: 'Coinbase boarding',
      summary: 'Checks the registration proof that boards the exact 1,250,000,000-sat coinbase into the Claims vault with the initial unpaid root and a 2,000-sat intent fee.',
    },
    {
      id: 'claims',
      file: 'Claims.ark',
      role: 'Miner-authorized payouts',
      summary: 'Checks a miner signature against the epoch, index, amount, and destination, folds the 16-level claim proof from the paid leaf to the successor root, and carries the remaining balance into the next vault.',
    },
    {
      id: 'many',
      file: 'Many.ark',
      role: '100-miner payout leaf',
      summary: 'Commits to the ordered Arkade destination script and sat amount for up to 100 miners, then verifies that registration creates the exact payout vector and zero-value extension.',
    },
    {
      id: 'reserve',
      file: 'ReserveLedger.ark',
      role: 'Pay per share',
      summary: 'Checks a proof of work against one of two committed jobs. Each job pays 1,000 sats to its assigned miner once. The remaining sats stay in the same reserve contract.',
    },
  ].map(contract => ({
    ...contract,
    source: readFileSync(join(ROOT, contract.file), 'utf8').replace(/\r\n/g, '\n').trimEnd(),
  }));

  const data = {
    reserve,
    pool: {
      ...pool,
      finder: pool.rows.find((row: any) => row.key === run.winner.key).name,
    },
    direct: {
      ...direct,
      ignored: {
        key: ignored.key,
        slot: ignored.slot,
        hash: ignored.work.hash,
        header: ignored.work.header,
        extra2: ignored.solution.extra2,
        nonce: ignored.solution.nonce,
        ntime: ignored.solution.ntime,
        poolAcceptedBefore: ignored.before.shares_accepted,
        poolAcceptedAfter: ignored.channel.shares_accepted,
        poolSequenceBefore: ignored.before.last_share_sequence_number,
        poolSequenceAfter: ignored.channel.last_share_sequence_number,
      },
    },
    sri,
    many: {
      reward: many.coin.amount,
      fee: 2000,
      window: many.window,
      members: many.params.members,
      height: many.height,
      txid: many.txid,
      coin: many.coin.coin,
      batch: many.batch.commitment,
      payoutCount: many.vtxos.length,
      recovery: manyRecovery.payouts.map((p: any) => ({
        index: p.index,
        amount: p.amount,
        key: p.key,
      })),
    },
    claims: {
      count: claims.requests.length,
      totalVb: claims.totalVb,
      leafVb: claims.leafVb,
      ancestors: claims.ancestors,
    },
    contracts,
  };
  writeFileSync(join(docs, 'data.js'),
    'window.STRATUMV2_ARKADE_DATA = ' + JSON.stringify(data) + ';\n', 'utf8');

  const claimRows = claimsRecord.params.members.map((member: any, index: number) =>
    `<tr><td>${String(index + 1).padStart(3, '0')}</td><td><code>${esc(member.key)}</code></td>` +
    `<td class="num">${fmt(member.amount)}</td></tr>`).join('');
  writeFileSync(join(docs, 'reports', 'claims.html'), reportPage(
    '128 claims from one Arkade VTXO',
    'Evidence · miner-authorized claims',
    `${summaryCards([
      ['Verified claims', String(claims.requests.length)],
      ['Share window', `${claimsRecord.shares.length} shares`],
      ['Leaf size', `${claims.leafVb} vB`],
      ['Full exit chain', `${fmt(claims.totalVb)} vB`],
      ['Ancestors checked', String(claims.ancestors)],
      ['Shared VTXO', '312,498,000 sats'],
    ])}
    <section class="report-section">
      <h2>What the capture shows</h2>
      <p>Claims.ark spends one shared VTXO through a sequence of single-use miner authorizations. Each claim proves membership in a 16-level unpaid Merkle tree, pays the exact destination, and replaces the root. The final claim empties the balance and produces no continuation output.</p>
      <p>The second claimant also exited on Bitcoin after the Arkade operator, signer, and wallet were stopped. TypeScript reconstructs the authorization and refund trees. The Arkade virtual machine checks each authenticated checkpoint and transaction.</p>
    </section>
    <section class="report-section">
      <div class="report-section-head"><h2>Miner payout list</h2><span class="mono">${claimsRecord.params.members.length} distinct keys</span></div>
      <div class="report-table-wrap"><table class="report-table"><thead><tr><th>#</th><th>Miner x-only key</th><th class="num">Payout (sats)</th></tr></thead><tbody>${claimRows}</tbody></table></div>
    </section>`,
  ), 'utf8');

  const counts = new Map<string, number>();
  for (const key of many.window) counts.set(key, (counts.get(key) ?? 0) + 1);
  const manySorted = [...many.params.members].sort((a: any, b: any) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const manyRows = manySorted.map((member: any, index: number) =>
    `<tr><td>${String(index + 1).padStart(3, '0')}</td><td><code>${esc(member.key)}</code></td>` +
    `<td class="num">${counts.get(member.key) ?? 0}</td><td class="num">${fmt(member.amount)}</td></tr>`).join('');
  writeFileSync(join(docs, 'reports', 'many.html'), reportPage(
    '100 miners from one coinbase output',
    'Evidence · shared payout leaf',
    `${summaryCards([
      ['Distinct miners', '100'],
      ['Window shares', String(many.window.length)],
      ['Coinbase outputs', '1'],
      ['Miner VTXOs', String(many.vtxos.length)],
      ['Net value', `${fmt(many.coin.amount - 2000)} sats`],
      ['Captured height', String(many.height)],
    ])}
    <section class="report-section">
      <h2>What the capture shows</h2>
      <p>Many.ark commits to the ordered payout vector through a single digest. The Arkade boarding proof creates 100 VTXOs from one spendable coinbase output. After the operator, signer, and wallet stopped, two selected miners unrolled their paths and withdrew with their own CSV keys.</p>
      <p>The TypeScript audit verifies both boarding signatures, the signed tree, all 100 VTXO outpoints, and both selections. The Go Arkade VM checks the exact payout vector against a one-sat transfer, changed destination, missing entry, duplicate, and reversed order.</p>
    </section>
    <section class="report-section">
      <div class="report-section-head"><h2>Recovery withdrawals</h2><span class="mono">operator stopped</span></div>
      <p>${manyRecovery.payouts.map((payout: any) =>
        `Miner index ${payout.index} withdrew ${fmt(payout.amount)} sats.`).join(' ')}</p>
    </section>
    <section class="report-section">
      <div class="report-section-head"><h2>Payout list</h2><span class="mono">128 shares · 100 miners</span></div>
      <div class="report-table-wrap"><table class="report-table"><thead><tr><th>#</th><th>Miner x-only key</th><th class="num">Shares</th><th class="num">Payout (sats)</th></tr></thead><tbody>${manyRows}</tbody></table></div>
    </section>`,
  ), 'utf8');
  console.log('Built GitHub Pages data and copied report assets.');
}

if (isMain(import.meta.url)) buildPages();
