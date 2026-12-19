'use strict';

(() => {
  const DATA = window.STRATUMV2_ARKADE_DATA;
  if (!DATA) return;

  const byId = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[<>&"']/g, ch => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;',
  }[ch]));
  const fmt = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString('en-US') : '—';
  const short = (value, head = 8, tail = 6) =>
    value ? String(value).slice(0, head) + '…' + String(value).slice(-tail) : '—';

  const direct = DATA.direct;
  const directView = direct.direct;
  const ignored = direct.ignored;
  const rigs = direct.rows;
  const stepInfo = [
    {
      short: 'Connect', label: 'Connect', note: '3 SV2 channels',
      kind: 'SETUP', title: 'Three rigs open Stratum V2 channels',
      text: 'Each local rig uses its own SRI SV1 translator. The translators open separate SV2 extended channels to the pinned Stratum reference pool.',
      state: 'SV2 channels: 3 · SRI revision 499b92f4',
      pool: 0, credits: 0, accepted: [0, 0, 0], credited: [0, 0, 0],
      amounts: false, claims: false, recovered: false,
    },
    {
      short: 'Score', label: 'Score shares', note: 'SRI accepts 5',
      kind: 'SCORING', title: 'SRI accepts five shares',
      text: 'Rig 01 submits three scoring shares, Rig 02 submits two, and Rig 03 waits on its single submission. The pool uses Bitcoin Core over IPC for the shared template.',
      state: 'accepted = 5 · pool accounting is offchain',
      pool: 5, credits: 5, accepted: [3, 2, 0], credited: [3, 2, 0],
      amounts: false, claims: false, recovered: false,
    },
    {
      short: 'Omit', label: 'Ignore share', note: 'No upstream ack',
      kind: 'OMITTED', title: 'The pool logs and drops Rig 03’s share',
      text: 'The fault patch matches the selected extranonce, writes the complete incoming message to the pool log, and returns before normal share handling. Rig 03 remains at zero accepted and zero rejected.',
      state: 'SRI_LAB_IGNORED slot = 2\nshare = ' + short(ignored.hash),
      pool: 5, credits: 5, accepted: [3, 2, 0], credited: [3, 2, 0],
      amounts: false, claims: false, recovered: false, alert: true,
    },
    {
      short: 'Credit', label: 'Direct credit', note: 'No pool signature',
      kind: 'DIRECT CREDIT', title: 'Rig 03 submits the same header to Arkade',
      text: 'The SRI pool is paused. Rig 03 sends its original 80-byte header and slot proof to the keyless Arkade client. ShareLedger.credit verifies the work and records slot 2 without any pool signature.',
      state: 'bitmap[2] 0 → 1 · count 5 → 6\nledger tx ' + short(directView.ledgerTx),
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: false, claims: false, recovered: true,
    },
    {
      short: 'Close', label: 'Close ledger', note: '6 credits · 0 txs',
      kind: 'LEDGER CLOSED', title: 'Six credits, zero Bitcoin accounting transactions',
      text: 'The successor VTXO keeps the same 20,000-sat balance and script while updating the 128-byte bitmap and four-byte count. The Bitcoin tip and mempool sequence stay unchanged.',
      state: 'accounts = 6 · bitcoin txs = 0\nledger ' + short(directView.ledgerTx),
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: true, claims: false, recovered: true,
    },
    {
      short: 'Mine', label: 'Find block', note: 'Workers verify payout',
      kind: 'WINNING BLOCK', title: 'Workers verify the payout and SRI finds the block',
      text: 'The six credited slots determine the payout vector. All three workers rebuild the exact payout contract before hashing. Rig 01 submits the winning header and Core accepts block 301 with one spendable Taproot contract output.',
      state: 'coinbase #301 · 3 workers verified\ntxid ' + short(direct.coinbase),
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: true, claims: false, recovered: true,
    },
    {
      short: 'Board', label: 'Board reward', note: '1 claim VTXO',
      kind: 'MATURITY', title: 'After 100 blocks, the coinbase boards into one claim VTXO',
      text: 'The 1,250,000,000-sat coinbase spends after maturity into one Arkade batch with a 2,000-sat fee. The claim contract stores the unpaid miner root, and each miner signs a destination-bound claim.',
      state: 'batch ' + short(direct.batch) + '\nclaims = 3 · remaining = 0',
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: true, claims: true, recovered: true,
    },
    {
      short: 'Exit', label: 'Independent exit', note: 'Operator offline',
      kind: 'INDEPENDENT EXIT', title: 'Arkade operator stopped; Rig 03 withdraws on Bitcoin',
      text: 'The runner stops arkd, its signer, and its wallet, then publishes the saved unroll path with fee sponsorship. Rig 03 spends its own CSV exit after five blocks and receives 208,332,000 sats on Bitcoin regtest.',
      state: 'withdrawal ' + short(direct.withdrawal) + '\nwithdrawn = 208,332,000 sats',
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: true, claims: true, recovered: true,
    },
  ];

  let step = 0;
  let demoTimer = null;
  let loopTimer = null;

  function renderSteps() {
    byId('stepRail').innerHTML = stepInfo.map((item, index) =>
      `<li><button class="step-btn${index === step ? ' is-active' : ''}${index < step ? ' is-done' : ''}" data-step="${index}" aria-pressed="${index === step}">` +
      `<span class="step-num">${String(index + 1).padStart(2, '0')}</span>` +
      `<strong>${esc(item.short)}</strong><small>${esc(item.note)}</small></button></li>`,
    ).join('');
  }

  function renderIdList() {
    const claim = direct.rows.find(row => row.name === 'Rig 03')?.claim;
    const items = [
      ['Ignored share hash', ignored.hash],
      ['Arkade ledger tx', directView.ledgerTx],
      ['Rig 03 claim tx', claim],
      ['Bitcoin withdrawal', direct.withdrawal],
    ];
    byId('idList').innerHTML = items.map(([label, value]) =>
      `<div class="id-row"><span>${esc(label)}</span><code title="${esc(value)}">${esc(short(value, 10, 6))}</code>` +
      `<button class="copy-btn" data-copy="${esc(value)}">Copy</button></div>`,
    ).join('');
  }

  function renderDemo() {
    const info = stepInfo[step];
    renderSteps();
    byId('demoProgress').textContent = `Step ${step + 1} of 8`;
    byId('demoRows').innerHTML = rigs.map((rig, i) => {
      const accepted = info.accepted[i];
      const credited = info.credited[i];
      const amount = info.amounts ? fmt(rig.amount) : '—';
      let claimLabel = 'Pending';
      let claimClass = '';
      if (info.claims) {
        claimLabel = 'Paid';
        claimClass = ' paid';
      } else if (rig.name === 'Rig 03' && info.recovered && step === 3) {
        claimLabel = 'Recovered';
        claimClass = ' recovered';
      }
      const claim = claimClass === ' recovered'
        ? `<span class="claim-tag recovered">${claimLabel}</span>`
        : `<span class="claim-tag${claimClass}">${claimLabel}</span>`;
      return `<tr><td class="rig">${esc(rig.name)}${rig.name === 'Rig 03' && info.recovered ? ' · omitted' : ''}</td>` +
        `<td>${accepted}</td><td>${credited}</td><td class="amount">${amount}</td><td>${claim}</td></tr>`;
    }).join('');
    byId('accountingPill').textContent = step >= 4 ? '0 Bitcoin accounting tx' : 'Offchain accounting';
    byId('accountingPill').className = 'pill' + (step >= 4 ? '' : ' neutral');
    byId('detailKind').textContent = info.kind;
    byId('detailTitle').textContent = info.title;
    byId('detailText').textContent = info.text;
    const panel = document.querySelector('.detail-panel');
    panel.classList.toggle('is-alert', Boolean(info.alert));
    panel.classList.toggle('is-live', !info.alert && step >= 2);
    byId('poolCount').textContent = fmt(info.pool);
    byId('creditCount').textContent = fmt(info.credits);
    byId('recoveredAmount').textContent = info.recovered ? fmt(directView.amount) : '—';
    byId('stateCode').textContent = info.state;
    byId('demoNote').textContent = step === 7
      ? 'Recovered: Rig 03 withdrew 208,332,000 sats after a 1,000-sat miner fee. Share accounting used zero Bitcoin transactions.'
      : 'Every credit is an Arkade state transition; only the mined reward, boarding, and final withdrawal use Bitcoin.';
    renderIdList();
  }

  function stopDemo() {
    if (demoTimer) clearInterval(demoTimer);
    demoTimer = null;
  }

  function startDemo() {
    stopDemo();
    if (step >= 7) {
      step = 0;
      renderDemo();
    }
    demoTimer = setInterval(() => {
      if (step >= 7) {
        stopDemo();
        if (byId('autoLoop').checked) loopTimer = setTimeout(startDemo, 1800);
        return;
      }
      step += 1;
      renderDemo();
    }, 1500);
  }

  byId('demoRun').addEventListener('click', startDemo);
  byId('demoStep').addEventListener('click', () => {
    stopDemo();
    step = Math.min(7, step + 1);
    renderDemo();
  });
  byId('demoReset').addEventListener('click', () => {
    stopDemo();
    step = 0;
    renderDemo();
  });
  byId('stepRail').addEventListener('click', event => {
    const button = event.target.closest('[data-step]');
    if (!button) return;
    stopDemo();
    step = Number(button.dataset.step);
    renderDemo();
  });
  document.addEventListener('click', async event => {
    const button = event.target.closest('.copy-btn');
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Selected';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1400);
  });

  function splitWindow(windowKeys, total, fee) {
    const net = total - fee;
    const counts = new Map();
    for (const key of windowKeys) counts.set(key, (counts.get(key) || 0) + 1);
    const n = windowKeys.length;
    const units = [...counts.entries()].map(([key, count]) => ({
      key, count, amount: Math.floor(net * count / n), remainder: (net * count) % n,
    }));
    let left = net - units.reduce((sum, unit) => sum + unit.amount, 0);
    const ranked = [...units].sort((a, b) => b.remainder - a.remainder ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (let i = 0; i < left; i++) ranked[i].amount += 1;
    return units.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  }

  function renderCalculator() {
    const range = byId('windowRange');
    const n = Number(range.value);
    const windowKeys = DATA.many.window.slice(0, n);
    const units = splitWindow(windowKeys, DATA.many.reward, DATA.many.fee);
    const net = DATA.many.reward - DATA.many.fee;
    const maxAmount = Math.max(...units.map(unit => unit.amount), 1);
    byId('windowValue').textContent = String(n);
    byId('calcMiners').textContent = fmt(units.length);
    byId('calcShares').textContent = fmt(n);
    byId('calcNet').textContent = fmt(net);
    byId('calcFeeLine').textContent = `after ${fmt(DATA.many.fee)}-sat fee`;
    byId('calcMode').textContent = n === 128
      ? 'Captured full run · 100 miners'
      : `Simulated first ${n} shares of captured order`;
    byId('allocationList').innerHTML = units.map((unit, index) =>
      `<div class="alloc-row">` +
      `<span class="alloc-key" title="${esc(unit.key)}">Miner ${String(index + 1).padStart(3, '0')} · ${esc(short(unit.key, 6, 4))}</span>` +
      `<span class="alloc-shares">${unit.count} ${unit.count === 1 ? 'share' : 'shares'}</span>` +
      `<div class="alloc-bar" aria-hidden="true"><i style="width:${(unit.amount / maxAmount * 100).toFixed(2)}%"></i></div>` +
      `<strong class="alloc-amount">${fmt(unit.amount)}</strong></div>`,
    ).join('');
  }

  byId('windowRange').addEventListener('input', renderCalculator);
  byId('calcReset').addEventListener('click', () => {
    byId('windowRange').value = '128';
    renderCalculator();
  });

  const evidence = {
    direct: {
      title: 'A direct Arkade credit recovers the ignored share.',
      copy: 'The pool acknowledged five shares and returned before handling Rig 03’s submission. Rig 03 sent the same 80-byte header directly to ShareLedger.credit while SRI was paused. Six credits closed the ledger, the payout contract paid all three rigs, and Rig 03 exited on Bitcoin with the Arkade operator offline.',
      metrics: [
        ['Pool accepted', '5'], ['Arkade credits', '6'],
        ['Accounting txs', '0'], ['Recovered payout', '208,333,000 sats'],
        ['Withdrawal', '208,332,000 sats'], ['Window', '6 slots / 96 committed'],
      ],
      points: [
        'ShareLedger verifies the slot path, double-SHA256 header hash, scoring interval, bitmap change, and unchanged balance.',
        'Arkade rejected invalid work, a changed beneficiary, a replay, a removed credit, and a seventh credit.',
        'The single coinbase output was spent only for the payout batch; the final withdrawal confirmed at block 412.',
      ],
      link: 'reports/stratumv2-arkade-report.html', linkLabel: 'Open the direct recovery report',
    },
    pool: {
      title: 'The unmodified Stratum V2 reference pool pays one Arkade reward contract.',
      copy: 'Three local rigs use separate SRI translators to connect to the stock pool. Six accepted shares determine the payout contract. After maturity, Arkade boards the single coinbase output into one claim VTXO, and each miner authorizes its own payout.',
      metrics: [
        ['Accepted shares', String(DATA.sri.rows.reduce((n, row) => n + row.shares, 0))],
        ['Miner claims', String(DATA.sri.rows.length)],
        ['Net payout', '1,249,998,000 sats'],
        ['Boarding fee', '2,000 sats'],
        ['Coinbase height', '301'], ['Withdrawal confirmed', '412'],
      ],
      points: [
        'Workers reconstruct the payout contract before hashing and reject changed jobs.',
        'The pool uses the original SRI reference binaries with Bitcoin Core IPC.',
        'The recorded capture verifies the SV2 handshakes, share acknowledgments, receipts, winning header, batch, claims, and withdrawal.',
      ],
      link: 'reports/sri-report.html', linkLabel: 'Open the stock-pool report',
    },
    claims: {
      title: '128 miners redeem from one shared VTXO with single-use authorizations.',
      copy: 'Each miner signs a destination-bound claim ticket. Claims.ark uses CHECKSIGFROMSTACK and a 16-level unpaid Merkle tree, deleting one leaf per claim. A ticket cannot be reused on the successor, and changing the payout or remaining balance fails the script.',
      metrics: [
        ['Claims verified', String(DATA.claims.count)],
        ['Leaf size', `${DATA.claims.leafVb} vB`],
        ['Full exit chain', `${DATA.claims.totalVb.toLocaleString('en-US')} vB`],
        ['Ancestors checked', String(DATA.claims.ancestors)],
        ['Share window', '160 shares'], ['Independent exit', 'second claimant'],
      ],
      points: [
        'The claim proof is refreshed by the relayer without a new miner signature.',
        'The final claim empties the balance and leaves no continuation output.',
        'The Go Arkade VM checks each authenticated transition and rejects a missing parent packet.',
      ],
      link: 'reports/claims.html', linkLabel: 'Open the 128-claim report',
    },
    many: {
      title: 'One coinbase output creates 100 miner VTXOs without miner signatures.',
      copy: "A 128-share window covering 100 distinct miner keys commits to one ordered payout digest. Arkade's boarding proof creates 100 VTXOs from one coinbase output. After the Arkade operator stopped, the first and last miners unrolled their branches and withdrew independently.",
      metrics: [
        ['Distinct miners', '100'], ['Window shares', '128'],
        ['Coinbase outputs', '1'], ['Miner VTXOs', String(DATA.many.payoutCount)],
        ['Net value', '1,249,998,000 sats'], ['Captured height', String(DATA.many.height)],
      ],
      points: [
        'The payout digest covers every Arkade script and sat amount in order.',
        'Arkade rejected a one-sat transfer, a changed destination, a missing entry, a duplicate, and a reversed order.',
        'Two selected miners withdrew with the Arkade operator, signer, and wallet offline.',
      ],
      link: 'reports/many.html', linkLabel: 'Open the 100-miner report',
    },
  };

  function renderEvidence(key) {
    const item = evidence[key] || evidence.direct;
    document.querySelectorAll('.ev-tab').forEach(button => {
      const active = button.dataset.evidence === key;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
    byId('evidencePanel').innerHTML =
      `<div><h3>${esc(item.title)}</h3><p class="ev-copy">${esc(item.copy)}</p>` +
      `<ul class="ev-points">${item.points.map(point => `<li>${esc(point)}</li>`).join('')}</ul>` +
      `<a class="ev-link" href="${esc(item.link)}">${esc(item.linkLabel)}` +
      `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 4h8v8m0-8-9 9M5 6H4v10h10v-1"/></svg></a></div>` +
      `<div class="ev-metrics">${item.metrics.map(([label, value]) =>
        `<div><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('')}</div>`;
  }

  document.querySelectorAll('.ev-tab').forEach(button => {
    button.addEventListener('click', () => renderEvidence(button.dataset.evidence));
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      const tabs = [...document.querySelectorAll('.ev-tab')];
      const index = (tabs.indexOf(button) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[index].focus();
      renderEvidence(tabs[index].dataset.evidence);
    });
  });

  renderDemo();
  renderCalculator();
  renderEvidence('direct');
})();
