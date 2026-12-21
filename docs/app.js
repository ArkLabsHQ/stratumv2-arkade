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
  const flashCell = (cell, color = 'rgba(88,60,224,.18)') => flash(cell, [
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
      text: 'Each simulated rig connects through a translator to the same Stratum V2 reference pool. The miners check the 96 eligible jobs before they start.',
      state: 'SV2 channels: 3 · 96 allowed slots · SRI revision 499b92f4',
      pool: 0, credits: 0, accepted: [0, 0, 0], credited: [0, 0, 0],
      amounts: false, claims: false, recovered: false,
    },
    {
      short: 'Score', label: 'Score shares', note: 'SRI accepts 5',
      kind: 'SCORING', title: 'SRI accepts five shares',
      text: 'Rig 01 submits three shares and Rig 02 submits two. The pool accepts all five. Arkade records a credit for each one.',
      state: 'accepted = 5 · pool accounting is offchain',
      pool: 5, credits: 5, accepted: [3, 2, 0], credited: [3, 2, 0],
      amounts: false, claims: false, recovered: false,
    },
    {
      short: 'Omit', label: 'Ignore share', note: 'No upstream ack',
      kind: 'OMITTED', title: 'The pool ignores Rig 03’s share',
      text: 'The test patch logs the submission and skips the normal acknowledgement. The miner still has the original header as proof of work.',
      state: 'SRI_LAB_IGNORED slot = 2\nshare = ' + short(ignored.hash),
      pool: 5, credits: 5, accepted: [3, 2, 0], credited: [3, 2, 0],
      amounts: false, claims: false, recovered: false, alert: true,
    },
    {
      short: 'Credit', label: 'Direct credit', note: 'No pool signature',
      kind: 'DIRECT CREDIT', title: 'Rig 03 submits the same header to Arkade',
      text: 'With the pool paused, Rig 03 sends its original header and job proof to Arkade. ShareLedger verifies the work and credits slot 2 without a pool signature.',
      state: 'bitmap[2] 0 → 1 · count 5 → 6\nledger tx ' + short(directView.ledgerTx),
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: false, claims: false, recovered: true,
    },
    {
      short: 'Close', label: 'Close ledger', note: '6 credits · 0 txs',
      kind: 'LEDGER CLOSED', title: 'Six credits close the window',
      text: 'Arkade updates the record of used job slots. The ledger’s 20,000 sats stay in the same contract. The Bitcoin tip and mempool stay unchanged.',
      state: 'accounts = 6 · bitcoin txs = 0\nledger ' + short(directView.ledgerTx),
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: true, claims: false, recovered: true,
    },
    {
      short: 'Mine', label: 'Find block', note: 'Workers verify payout',
      kind: 'WINNING BLOCK', title: 'Rig 01 finds the block',
      text: 'The three miners check that the new job pays the split that includes Rig 03. The reference pool submits the winning block at height 301.',
      state: 'coinbase #301 · 3 workers verified\ntxid ' + short(direct.coinbase),
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: true, claims: false, recovered: true,
    },
    {
      short: 'Board', label: 'Board reward', note: '1 claim VTXO',
      kind: 'MATURITY', title: 'The mature reward moves to Arkade',
      text: 'After 100 blocks, the reward can move into one shared VTXO. Each miner signs for their own payout. Together they receive 1,249,998,000 sats after the 2,000-sat boarding fee.',
      state: 'batch ' + short(direct.batch) + '\nclaims = 3 · remaining = 0',
      pool: 5, credits: 6, accepted: [3, 2, 0], credited: [3, 2, 1],
      amounts: true, claims: true, recovered: true,
    },
    {
      short: 'Exit', label: 'Independent exit', note: 'Operator offline',
      kind: 'INDEPENDENT EXIT', title: 'Rig 03 withdraws with the operator offline',
      text: 'Rig 03 publishes the transactions that bring its claimed balance onto Bitcoin. After the five-block delay, the miner withdraws 208,332,000 sats on regtest.',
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
    const rail = byId('stepRail');
    if (!rail) return;
    rail.innerHTML = stepInfo.map((item, index) =>
      `<li><button class="step-btn" data-step="${index}" aria-pressed="false">` +
      `<span class="step-num">${String(index + 1).padStart(2, '0')}</span>` +
      `<strong>${esc(item.short)}</strong><small>${esc(item.note)}</small></button></li>`,
    ).join('');
    stepsBuilt = true;
  }

  function updateSteps() {
    const rail = byId('stepRail');
    if (!rail) return;
    for (const button of rail.querySelectorAll('.step-btn')) {
      const index = Number(button.dataset.step);
      const active = index === step;
      button.classList.toggle('is-active', active);
      button.classList.toggle('is-done', index < step);
      button.setAttribute('aria-pressed', String(active));
    }
  }

  function renderIdList() {
    const list = byId('idList');
    if (!list) return;
    const claim = direct.rows.find(row => row.name === 'Rig 03')?.claim;
    const items = [
      ['Ignored share hash', ignored.hash],
      ['Arkade ledger tx', directView.ledgerTx],
      ['Rig 03 claim tx', claim],
      ['Bitcoin withdrawal', direct.withdrawal],
    ];
    list.innerHTML = items.map(([label, value]) =>
      `<div class="id-row"><span>${esc(label)}</span><code>${esc(value)}</code>` +
      `<button class="copy-btn" data-copy="${esc(value)}">Copy</button></div>`,
    ).join('');
  }

  function initDemoTable() {
    const body = byId('demoRows');
    if (!body) return;
    body.innerHTML = rigs.map((rig, index) =>
      `<tr data-rig="${index}">` +
      `<td class="miner-cell"><span class="rig-name">${esc(rig.name)}</span><span class="rig-extra"></span></td>` +
      `<td class="accepted"></td><td class="credited"></td><td class="amount"></td><td class="claim"></td></tr>`,
    ).join('');
  }

  function updateDemoTable(info, animate) {
    const body = byId('demoRows');
    if (!body) return;
    const rows = body.rows;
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
      const omitted = rig.name === 'Rig 03' && Boolean(info.alert);

      if (previous.accepted !== accepted) {
        row.cells[1].textContent = accepted;
        if (animate) flashCell(row.cells[1], 'rgba(88,60,224,.17)');
        previous.accepted = accepted;
      }
      if (previous.credited !== credited) {
        row.cells[2].textContent = credited;
        if (animate) flashCell(row.cells[2], 'rgba(9,112,86,.17)');
        previous.credited = credited;
      }
      if (previous.amount !== amount) {
        row.cells[3].textContent = amount;
        if (animate) flashCell(row.cells[3], 'rgba(9,112,86,.15)');
        previous.amount = amount;
      }
      const extra = row.querySelector('.rig-extra');
      if (previous.omitted !== omitted) {
        extra.textContent = omitted ? ' · omitted' : '';
        extra.classList.toggle('is-shown', omitted);
        if (animate && omitted) flashCell(row.cells[0], 'rgba(88,60,224,.15)');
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
          flashCell(claimCell, claimClass === ' paid' ? 'rgba(9,112,86,.16)' : 'rgba(88,60,224,.16)');
        }
        previous.claimLabel = claimLabel;
        previous.claimClass = claimClass;
      }
      row.classList.toggle('is-omitted', omitted);
    });
  }

  function renderDemo() {
    const required = ['demoProgress', 'demoProgressBar', 'detailKind', 'detailTitle', 'detailText',
      'stateCode', 'accountingPill', 'poolCount', 'creditCount', 'recoveredAmount', 'demoNote',
      'demoRows', 'stepRail'];
    if (!required.every(id => byId(id)) || !document.querySelector('.detail-panel')) return;
    const info = stepInfo[step];
    const animate = demoRendered;
    initSteps();
    updateSteps();
    updatePlayback();
    setText(byId('demoProgress'), `Step ${step + 1} of ${stepInfo.length}`, animate);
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
    const pillText = step >= 4 ? '0 Bitcoin txs for accounting' : 'Offchain accounting';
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
    setText(byId('demoNote'), step === lastStep
      ? 'Rig 03 withdrew 208,332,000 sats after a 1,000-sat fee. Accounting added no Bitcoin transactions.'
      : 'Arkade records each credit offchain. Bitcoin handles the reward, boarding and withdrawal.', animate);
    updateDemoTable(info, animate);
    demoRendered = true;
  }

  const lastStep = stepInfo.length - 1;
  function updatePlayback() {
    const play = byId('demoRun');
    play.querySelector('span').textContent = demoTimer ? 'Pause' : step === lastStep ? 'Replay' : 'Play';
    play.querySelector('use').setAttribute('href', demoTimer ? '#pause' : '#play');
    byId('demoStep').disabled = step === lastStep;
  }

  function stopDemo() {
    clearInterval(demoTimer);
    clearTimeout(loopTimer);
    demoTimer = loopTimer = null;
    updatePlayback();
  }

  function startDemo() {
    stopDemo();
    if (step === lastStep) step = 0;
    demoTimer = setInterval(() => {
      step++;
      if (step === lastStep) {
        stopDemo();
        if (byId('autoLoop').checked) loopTimer = setTimeout(startDemo, 6500);
      }
      renderDemo();
    }, 6500);
    renderDemo();
  }

  byId('watchRecovery').addEventListener('click', () => {
    step = 0;
    startDemo();
  });
  byId('demoRun').addEventListener('click', () => demoTimer ? stopDemo() : startDemo());
  byId('autoLoop').addEventListener('change', () => { if (loopTimer) stopDemo(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopDemo(); });
  byId('demoStep')?.addEventListener('click', () => {
    stopDemo();
    step = Math.min(lastStep, step + 1);
    renderDemo();
  });
  byId('demoReset')?.addEventListener('click', () => {
    stopDemo();
    step = 0;
    renderDemo();
  });
  byId('stepRail')?.addEventListener('click', event => {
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
      const source = button.id === 'contractCopy' ? byId('contractCode') : button.previousElementSibling;
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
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
    const list = byId('allocationList');
    if (!range || !list || !DATA.many || !Array.isArray(DATA.many.window)) return;
    const n = Number(range.value);
    const windowKeys = DATA.many.window.slice(0, n);
    const units = splitWindow(windowKeys, DATA.many.reward, DATA.many.fee);
    const net = DATA.many.reward - DATA.many.fee;
    const maxAmount = Math.max(...units.map(unit => unit.amount), 1);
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
          { opacity: .35, transform: 'translateY(4px)', color: '#583ce0' },
          { opacity: 1, transform: 'translateY(0)', color: '#141836' },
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
      ? 'Captured scale run · 100 miners'
      : `Captured share order · first ${n} shares`, animate);
    if (animate) pulseDiagram();
    calculatorReady = true;
  }

  byId('windowRange')?.addEventListener('input', () => renderCalculator(true));
  byId('calcReset')?.addEventListener('click', () => {
    const range = byId('windowRange');
    if (!range) return;
    range.value = '128';
    renderCalculator(true);
  });

  const evidence = {
    direct: {
      title: 'Arkade credits the omitted share',
      copy: 'The pool acknowledges five shares. While the pool is paused, Rig 03 sends its original header to Arkade. That sixth credit earns the miner 208,333,000 sats.',
      metrics: [
        ['Pool accepted', '5'], ['Arkade credits', '6'],
        ['Bitcoin txs for accounting', '0'], ['Recovered payout', '208,333,000 sats'],
        ['Withdrawal', '208,332,000 sats'], ['Window', '6 credits / 96 allowed'],
      ],
      points: [
        'Only the recovery test uses a patched pool.',
        'ShareLedger validates the 80-byte header, 96-slot Merkle path, scoring target, and bitmap transition.',
        'Rig 03’s direct credit takes the ledger from five to six while preserving the same 20,000-sat contract balance.',
        'All three workers rebuild the payout contract from the six credited slots before hashing.',
      ],
      link: 'reports/stratumv2-arkade-report.html', linkLabel: 'Open the recovery report',
    },
    pool: {
      title: 'An adapter signs receipts for accepted work',
      copy: 'The TypeScript adapter signs a receipt for each share accepted by the reference pool. Workers check those receipts against the payout contract. After maturity, Arkade boards the reward and each miner authorizes their own payout.',
      metrics: [
        ['Accepted shares', String(DATA.sri.rows.reduce((n, row) => n + row.shares, 0))],
        ['Miner claims', String(DATA.sri.rows.length)],
        ['Net payout', '1,249,998,000 sats'],
        ['Boarding fee', '2,000 sats'],
        ['Coinbase height', '301'], ['Withdrawal confirmed', '412'],
      ],
      points: [
        'The receipt key has no spending authority.',
        'Each translator connects to the pool over SV2. The pool connects to Bitcoin Core over IPC.',
        'Six accepted shares produce one boarded claim VTXO and three miner-authorized payouts.',
      ],
      link: 'reports/sri-report.html', linkLabel: 'Open the signed-receipt report',
    },
    claims: {
      title: '128 claims from one shared VTXO',
      copy: 'The miners draw from a shared balance. Claims.ark verifies each miner’s signature and pays their chosen destination exactly once.',
      metrics: [
        ['Claims verified', String(DATA.claims.count)],
        ['Leaf size', `${DATA.claims.leafVb} vB`],
        ['Full exit chain', `${DATA.claims.totalVb.toLocaleString('en-US')} vB`],
        ['Ancestors checked', String(DATA.claims.ancestors)],
        ['Share window', '160 shares'], ['Independent exit', 'second claimant'],
      ],
      points: [
        'A separate window of 160 shares sets the payouts for 128 miners.',
        'Each miner signs one destination-bound claim for its exact amount and payout script.',
        'Each claim removes one paid leaf, refreshes the proof root, and carries the remaining balance forward.',
        'The final claim empties the shared balance and closes the vault.',
      ],
      link: 'reports/claims.html', linkLabel: 'Open the 128-claim report',
    },
    many: {
      title: 'One output creates 100 miner balances',
      copy: 'The pool commits to 128 shares from 100 miners. Each miner receives a separate Arkade balance when the reward boards.',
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
    const panel = byId('evidencePanel');
    if (!panel) return;
    const item = evidence[key] || evidence.direct;
    document.querySelectorAll('.ev-tab').forEach(button => {
      const active = button.dataset.evidence === key;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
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
    const required = ['contractRole', 'contractName', 'contractSummary', 'contractPath',
      'contractLines', 'contractCode', 'contractCopy'];
    if (!required.every(elementId => byId(elementId))) return;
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
    byId('contractCode').parentElement.scrollTo(0, 0);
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

  if (!contractList.length) {
    const section = byId('contracts');
    if (section) section.hidden = true;
  }
  initSteps();
  initDemoTable();
  renderIdList();
  renderDemo();
  const defaultContract = contractMap.has('share-ledger') ? 'share-ledger' : contractList[0]?.id;
  if (defaultContract) renderContract(defaultContract, false);
  renderCalculator(false);
  renderEvidence('direct', false);
})();
