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
  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const motionOk = () => !motionQuery.matches;
  const EASE_OUT = 'cubic-bezier(.2,.8,.2,1)';
  const SPRING = 'cubic-bezier(.22,1.25,.36,1)';
  const flash = (element, frames, options = {}) => {
    if (!element || !motionOk() || typeof element.animate !== 'function') return;
    element.animate(frames, { duration: 300, easing: EASE_OUT, ...options });
  };
  const pulseText = element => flash(element, [
    { opacity: .42, transform: 'translateY(5px)' },
    { opacity: 1, transform: 'translateY(0)' },
  ], { duration: 280 });
  const flashCell = (cell, color = 'rgba(219,119,42,.18)') => flash(cell, [
    { backgroundColor: color },
    { backgroundColor: 'rgba(0,0,0,0)' },
  ], { duration: 620 });
  const setText = (element, value, animate = false) => {
    const next = String(value ?? '');
    if (!element || element.textContent === next) return false;
    element.textContent = next;
    if (animate) pulseText(element);
    return true;
  };

  const KEYWORDS = new Set(['pragma', 'contract', 'function', 'require', 'let', 'if', 'else', 'for', 'in', 'return', 'tapscript']);
  const TYPES = new Set(['bytes', 'bytes32', 'int', 'pubkey', 'signature', 'string', 'bool']);
  const BUILTINS = new Set(['tx', 'this', 'operator', 'sha256', 'hash256', 'checkSig', 'checkMultisig', 'checkSigFromStack', 'tweak', 'older', 'blocks', 'substr', 'size', 'int2bytes', 'bytes2uint']);
  const TOKEN_PATTERN = /(\/\/[^\n]*|"(?:\\.|[^"\\])*"|0x[0-9a-fA-F]+|\b\d+\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

  function highlightArkade(line) {
    let result = '';
    let last = 0;
    let match;
    TOKEN_PATTERN.lastIndex = 0;
    while ((match = TOKEN_PATTERN.exec(line))) {
      result += esc(line.slice(last, match.index));
      const token = match[0];
      let kind = '';
      if (token.startsWith('//')) kind = 'comment';
      else if (token.startsWith('"')) kind = 'string';
      else if (token.startsWith('0x')) kind = 'hex';
      else if (/^\d+$/.test(token)) kind = 'number';
      else if (KEYWORDS.has(token)) kind = 'keyword';
      else if (TYPES.has(token)) kind = 'type';
      else if (BUILTINS.has(token)) kind = 'builtin';
      else if (line[match.index + token.length] === '(') kind = 'call';
      result += kind ? `<span class="tok-${kind}">${esc(token)}</span>` : esc(token);
      last = TOKEN_PATTERN.lastIndex;
    }
    return result + esc(line.slice(last));
  }

  function renderContractCode(source) {
    return source.split('\n').map((line, index) =>
      `<span class="contract-line" style="--line:${Math.min(index, 12)}">` +
      `<span class="line-no">${String(index + 1).padStart(2, '0')}</span>` +
      `<span class="line-text">${highlightArkade(line) || ' '}</span></span>`,
    ).join('');
  }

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
      text: 'The fault patch matches the selected extranonce, writes the complete incoming message to the pool log, and returns before normal share handling. Rig 03’s share never enters the pool’s accounting.',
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
  let demoRendered = false;
  let stepsBuilt = false;
  let demoRowsState = [];
  let calculatorReady = false;
  let diagramTimer = null;
  let contractsReady = false;
  const allocationRows = new Map();
  const contractList = Array.isArray(DATA.contracts) ? DATA.contracts : [];
  const contractMap = new Map(contractList.map(contract => [contract.id, contract]));

  function initSteps() {
    if (stepsBuilt) return;
    byId('stepRail').innerHTML = stepInfo.map((item, index) =>
      `<li><button class="step-btn" data-step="${index}" aria-pressed="false">` +
      `<span class="step-num">${String(index + 1).padStart(2, '0')}</span>` +
      `<strong>${esc(item.short)}</strong><small>${esc(item.note)}</small></button></li>`,
    ).join('');
    stepsBuilt = true;
  }

  function updateSteps() {
    for (const button of byId('stepRail').querySelectorAll('.step-btn')) {
      const index = Number(button.dataset.step);
      const active = index === step;
      button.classList.toggle('is-active', active);
      button.classList.toggle('is-done', index < step);
      button.setAttribute('aria-pressed', String(active));
    }
  }

  const topologySteps = [
    { stages: ['rigs', 'sri', 'ledger', 'reward'], flows: ['sv1', 'sv2', 'payout'], alert: false },
    { stages: ['rigs', 'sri'], flows: ['sv1', 'sv2'], alert: false },
    { stages: ['rigs', 'sri'], flows: ['sv2'], alert: true },
    { stages: ['ledger'], flows: ['sv2'], alert: false },
    { stages: ['ledger'], flows: [], alert: false },
    { stages: ['sri', 'reward'], flows: ['payout'], alert: false },
    { stages: ['reward'], flows: ['payout'], alert: false },
    { stages: ['ledger', 'reward'], flows: ['payout'], alert: false },
  ];

  function updateTopology(animate) {
    const topology = byId('topology');
    if (!topology) return;
    const active = topologySteps[step] || topologySteps[0];
    topology.dataset.step = String(step);
    for (const column of topology.querySelectorAll('[data-stage]')) {
      column.classList.toggle('is-current', active.stages.includes(column.dataset.stage));
    }
    for (const connector of topology.querySelectorAll('[data-flow]')) {
      connector.classList.toggle('is-flowing', active.flows.includes(connector.dataset.flow));
    }
    const rigAlert = topology.querySelector('.topo-node-accent');
    if (rigAlert) rigAlert.classList.toggle('is-alert', active.alert);
    if (!animate || !motionOk()) return;
    [...topology.querySelectorAll('.topo-column.is-current .topo-node')].forEach((node, index) => {
      flash(node, [
        { transform: 'translateY(1px) scale(.985)' },
        { transform: 'translateY(-2px) scale(1.015)' },
        { transform: 'translateY(-2px) scale(1)' },
      ], { duration: 420, delay: index * 35 });
    });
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

  function initDemoTable() {
    byId('demoRows').innerHTML = rigs.map((rig, index) =>
      `<tr data-rig="${index}">` +
      `<td class="rig"><span class="rig-name">${esc(rig.name)}</span><span class="rig-extra"></span></td>` +
      `<td class="accepted"></td><td class="credited"></td><td class="amount"></td><td class="claim"></td></tr>`,
    ).join('');
  }

  function updateDemoTable(info, animate) {
    const rows = byId('demoRows').rows;
    rigs.forEach((rig, index) => {
      const row = rows[index];
      const previous = demoRowsState[index] || (demoRowsState[index] = {});
      const accepted = String(info.accepted[index]);
      const credited = String(info.credited[index]);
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
      const omitted = rig.name === 'Rig 03' && info.recovered;
      const omittedNow = Boolean(info.alert && rig.name === 'Rig 03');

      if (previous.accepted !== accepted) {
        row.cells[1].textContent = accepted;
        if (animate) flashCell(row.cells[1], 'rgba(219,119,42,.17)');
        previous.accepted = accepted;
      }
      if (previous.credited !== credited) {
        row.cells[2].textContent = credited;
        if (animate) flashCell(row.cells[2], 'rgba(29,101,74,.17)');
        previous.credited = credited;
      }
      if (previous.amount !== amount) {
        row.cells[3].textContent = amount;
        if (animate) flashCell(row.cells[3], 'rgba(29,101,74,.15)');
        previous.amount = amount;
      }
      const extra = row.querySelector('.rig-extra');
      if (previous.omitted !== omitted) {
        extra.textContent = omitted ? ' · omitted' : '';
        extra.classList.toggle('is-shown', omitted);
        if (animate && omitted) flashCell(row.cells[0], 'rgba(219,119,42,.15)');
        previous.omitted = omitted;
      }
      const claimCell = row.cells[4];
      let tag = claimCell.querySelector('.claim-tag');
      if (!tag) {
        tag = document.createElement('span');
        claimCell.append(tag);
      }
      if (previous.claimLabel !== claimLabel || previous.claimClass !== claimClass) {
        tag.className = 'claim-tag' + claimClass;
        tag.textContent = claimLabel;
        if (animate) {
          flash(tag, [
            { opacity: .2, transform: 'scale(.75) translateY(2px)' },
            { opacity: 1, transform: 'scale(1.14)' },
            { opacity: 1, transform: 'scale(1)' },
          ], { duration: 380, easing: SPRING });
          flashCell(claimCell, claimClass === ' paid' ? 'rgba(29,101,74,.16)' : 'rgba(219,119,42,.16)');
        }
        previous.claimLabel = claimLabel;
        previous.claimClass = claimClass;
      }
      row.classList.toggle('is-omitted', omittedNow);
    });
  }

  function renderDemo() {
    const info = stepInfo[step];
    const animate = demoRendered;
    initSteps();
    updateSteps();
    setText(byId('demoProgress'), `Step ${step + 1} of 8`, animate);
    byId('demoProgressBar').style.width = `${((step + 1) / stepInfo.length) * 100}%`;

    const panel = document.querySelector('.detail-panel');
    const wasAlert = panel.classList.contains('is-alert');
    const wasLive = panel.classList.contains('is-live');
    const isAlert = Boolean(info.alert);
    const isLive = !isAlert && step >= 2;
    panel.classList.toggle('is-alert', isAlert);
    panel.classList.toggle('is-live', isLive);
    if (animate && (wasAlert !== isAlert || wasLive !== isLive)) {
      flash(byId('detailLight'), [
        { transform: 'scale(.55)' },
        { transform: 'scale(1.35)' },
        { transform: 'scale(1)' },
      ], { duration: 420, easing: SPRING });
    }

    setText(byId('detailKind'), info.kind, animate);
    setText(byId('detailTitle'), info.title, animate);
    setText(byId('detailText'), info.text, animate);
    setText(byId('stateCode'), info.state, animate);

    const pill = byId('accountingPill');
    const pillText = step >= 4 ? '0 Bitcoin accounting tx' : 'Offchain accounting';
    const pillClass = 'pill' + (step >= 4 ? '' : ' neutral');
    if (pill.textContent !== pillText || pill.className !== pillClass) {
      pill.textContent = pillText;
      pill.className = pillClass;
      if (animate) flash(pill, [
        { transform: 'scale(.92)' },
        { transform: 'scale(1.05)' },
        { transform: 'scale(1)' },
      ], { duration: 360, easing: SPRING });
    }

    setText(byId('poolCount'), fmt(info.pool), animate);
    setText(byId('creditCount'), fmt(info.credits), animate);
    setText(byId('recoveredAmount'), info.recovered ? fmt(directView.amount) : '—', animate);
    setText(byId('demoNote'), step === 7
      ? 'Recovered: Rig 03 withdrew 208,332,000 sats after a 1,000-sat miner fee. Share accounting used zero Bitcoin transactions.'
      : 'Every credit is an Arkade state transition; only the mined reward, boarding, and final withdrawal use Bitcoin.', animate);
    updateDemoTable(info, animate);
    updateTopology(animate);
    demoRendered = true;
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
    if (!button || !button.dataset.copy) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Selected';
    }
    button.classList.add('is-copied');
    flash(button, [
      { transform: 'scale(.94)' },
      { transform: 'scale(1.06)' },
      { transform: 'scale(1)' },
    ], { duration: 320, easing: SPRING });
    setTimeout(() => {
      button.textContent = 'Copy';
      button.classList.remove('is-copied');
    }, 1400);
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

  function pulseDiagram() {
    if (!motionOk()) return;
    const diagram = document.querySelector('.one-to-many');
    if (!diagram) return;
    clearTimeout(diagramTimer);
    diagram.classList.remove('is-pulsing');
    void diagram.offsetWidth;
    diagram.classList.add('is-pulsing');
    diagramTimer = setTimeout(() => diagram.classList.remove('is-pulsing'), 780);
  }

  function renderCalculator(animate = calculatorReady) {
    const range = byId('windowRange');
    const n = Number(range.value);
    const windowKeys = DATA.many.window.slice(0, n);
    const units = splitWindow(windowKeys, DATA.many.reward, DATA.many.fee);
    const net = DATA.many.reward - DATA.many.fee;
    const maxAmount = Math.max(...units.map(unit => unit.amount), 1);
    const list = byId('allocationList');
    const keys = new Set(units.map(unit => unit.key));

    for (const [key, row] of allocationRows) {
      if (keys.has(key)) continue;
      row.remove();
      allocationRows.delete(key);
    }

    units.forEach((unit, index) => {
      let row = allocationRows.get(unit.key);
      let created = false;
      if (!row) {
        row = document.createElement('div');
        row.className = animate ? 'alloc-row is-new' : 'alloc-row';
        row.dataset.key = unit.key;
        row.innerHTML = '<span class="alloc-key"></span><span class="alloc-shares"></span>' +
          '<div class="alloc-bar" aria-hidden="true"><i></i></div><strong class="alloc-amount"></strong>';
        list.append(row);
        allocationRows.set(unit.key, row);
        created = true;
        if (animate) setTimeout(() => row.classList.remove('is-new'), 420);
      }
      row.style.order = String(index);

      const keyElement = row.querySelector('.alloc-key');
      keyElement.title = unit.key;
      setText(keyElement, `Miner ${String(index + 1).padStart(3, '0')} · ${short(unit.key, 6, 4)}`, false);

      const sharesElement = row.querySelector('.alloc-shares');
      setText(sharesElement, `${unit.count} ${unit.count === 1 ? 'share' : 'shares'}`, animate && !created);

      const amountElement = row.querySelector('.alloc-amount');
      if (setText(amountElement, fmt(unit.amount), false) && animate) {
        flash(amountElement, [
          { opacity: .35, transform: 'translateY(4px)', color: '#a64a18' },
          { opacity: 1, transform: 'translateY(0)', color: '#19211c' },
        ], { duration: 300 });
      }

      const fill = row.querySelector('.alloc-bar i');
      const width = `${(unit.amount / maxAmount * 100).toFixed(2)}%`;
      fill.dataset.width = width;
      if (created) {
        fill.style.transition = 'none';
        fill.style.width = '0%';
        void fill.offsetWidth;
        fill.style.transition = '';
        if (animate) {
          requestAnimationFrame(() => {
            if (fill.isConnected) fill.style.width = fill.dataset.width;
          });
        } else {
          fill.style.width = width;
        }
      } else {
        fill.style.width = width;
      }
    });

    setText(byId('windowValue'), String(n), animate);
    setText(byId('calcMiners'), fmt(units.length), animate);
    setText(byId('calcShares'), fmt(n), animate);
    setText(byId('calcNet'), fmt(net), animate);
    setText(byId('calcFeeLine'), `after ${fmt(DATA.many.fee)}-sat fee`, false);
    setText(byId('calcMode'), n === 128
      ? 'Captured full run · 100 miners'
      : `Simulated first ${n} shares of captured order`, animate);
    if (animate) pulseDiagram();
    calculatorReady = true;
  }

  byId('windowRange').addEventListener('input', () => renderCalculator(true));
  byId('calcReset').addEventListener('click', () => {
    byId('windowRange').value = '128';
    renderCalculator(true);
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
        'ShareLedger validates the 80-byte header, 96-slot Merkle path, scoring target, and bitmap transition.',
        'Rig 03’s direct credit takes the ledger from five to six while preserving the same 20,000-sat contract balance.',
        'All three workers rebuild the payout contract from the six credited slots before hashing.',
      ],
      link: 'reports/stratumv2-arkade-report.html', linkLabel: 'Open the direct recovery report',
    },
    pool: {
      title: 'The SRI pool pays one Arkade reward contract.',
      copy: 'Three local rigs use separate SRI translators to connect to the pool. Six accepted shares determine the payout contract. After maturity, Arkade boards the single coinbase output into one claim VTXO, and each miner authorizes its own payout.',
      metrics: [
        ['Accepted shares', String(DATA.sri.rows.reduce((n, row) => n + row.shares, 0))],
        ['Miner claims', String(DATA.sri.rows.length)],
        ['Net payout', '1,249,998,000 sats'],
        ['Boarding fee', '2,000 sats'],
        ['Coinbase height', '301'], ['Withdrawal confirmed', '412'],
      ],
      points: [
        'Workers reconstruct the payout contract before hashing and pin the job they receive.',
        'The pool runs pool_sv2 and translator_sv2 over Bitcoin Core IPC.',
        'Six accepted shares produce one boarded claim VTXO and three miner-authorized payouts.',
      ],
      link: 'reports/sri-report.html', linkLabel: 'Open the SRI pool report',
    },
    claims: {
      title: '128 miners redeem from one shared VTXO with single-use authorizations.',
      copy: 'Claims.ark checks a destination-bound miner signature against the epoch, index, amount, and payout script. Each claim removes one paid leaf and carries the remaining balance into the next vault.',
      metrics: [
        ['Claims verified', String(DATA.claims.count)],
        ['Leaf size', `${DATA.claims.leafVb} vB`],
        ['Full exit chain', `${DATA.claims.totalVb.toLocaleString('en-US')} vB`],
        ['Ancestors checked', String(DATA.claims.ancestors)],
        ['Share window', '160 shares'], ['Independent exit', 'second claimant'],
      ],
      points: [
        'Each miner signs one destination-bound claim for its exact amount and payout script.',
        'Each claim removes one paid leaf, refreshes the proof root, and carries the remaining balance forward.',
        'The final claim empties the shared balance and closes the vault.',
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
        'The payout digest commits every Arkade destination program and sat amount in order.',
        'Arkade boards the single coinbase output into 100 spendable miner VTXOs.',
        'Two selected miners withdrew with the Arkade operator, signer, and wallet offline.',
      ],
      link: 'reports/many.html', linkLabel: 'Open the 100-miner report',
    },
  };

  function renderEvidence(key, animate = false) {
    const item = evidence[key] || evidence.direct;
    document.querySelectorAll('.ev-tab').forEach(button => {
      const active = button.dataset.evidence === key;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
    const panel = byId('evidencePanel');
    panel.innerHTML =
      `<div><h3>${esc(item.title)}</h3><p class="ev-copy">${esc(item.copy)}</p>` +
      `<ul class="ev-points">${item.points.map(point => `<li>${esc(point)}</li>`).join('')}</ul>` +
      `<a class="ev-link" href="${esc(item.link)}">${esc(item.linkLabel)}` +
      `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 4h8v8m0-8-9 9M5 6H4v10h10v-1"/></svg></a></div>` +
      `<div class="ev-metrics">${item.metrics.map(([label, value]) =>
        `<div><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('')}</div>`;
    if (animate) {
      flash(panel, [
        { opacity: .48, transform: 'translateY(8px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ], { duration: 320 });
      [...panel.querySelectorAll('.ev-metrics > div')].forEach((metric, index) =>
        flash(metric, [
          { opacity: 0, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ], { duration: 340, delay: index * 35, fill: 'backwards' }),
      );
    }
  }

  document.querySelectorAll('.ev-tab').forEach(button => {
    button.addEventListener('click', () => renderEvidence(button.dataset.evidence, true));
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      const tabs = [...document.querySelectorAll('.ev-tab')];
      const index = (tabs.indexOf(button) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[index].focus();
      renderEvidence(tabs[index].dataset.evidence, true);
    });
  });

  function renderContract(id, animate = contractsReady) {
    if (!contractList.length) return;
    const contract = contractMap.get(id) || contractList[0];
    document.querySelectorAll('.contract-tab').forEach(button => {
      const active = button.dataset.contract === contract.id;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
    setText(byId('contractRole'), contract.role, false);
    setText(byId('contractName'), contract.file, false);
    setText(byId('contractSummary'), contract.summary, false);
    setText(byId('contractPath'), contract.file, false);
    setText(byId('contractLines'), `${contract.source.split('\n').length} lines`, false);
    byId('contractCode').innerHTML = renderContractCode(contract.source);
    const copy = byId('contractCopy');
    copy.dataset.copy = contract.source;
    copy.textContent = 'Copy';
    copy.classList.remove('is-copied');
    const view = document.querySelector('.contract-view');
    if (animate && view) {
      flash(view, [
        { opacity: .5, transform: 'translateY(8px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ], { duration: 320 });
    }
    contractsReady = true;
  }

  document.querySelectorAll('.contract-tab').forEach(button => {
    button.addEventListener('click', () => renderContract(button.dataset.contract, true));
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      const tabs = [...document.querySelectorAll('.contract-tab')];
      const index = (tabs.indexOf(button) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[index].focus();
      renderContract(tabs[index].dataset.contract, true);
    });
  });

  const updateTopbar = () => document.body.classList.toggle('is-scrolled', window.scrollY > 8);
  window.addEventListener('scroll', updateTopbar, { passive: true });

  if (!contractList.length) {
    const section = byId('contracts');
    if (section) section.hidden = true;
  }
  initSteps();
  initDemoTable();
  renderIdList();
  updateTopbar();
  renderDemo();
  if (contractList.length) renderContract(contractList[0].id, false);
  renderCalculator(false);
  renderEvidence('direct', false);
})();
