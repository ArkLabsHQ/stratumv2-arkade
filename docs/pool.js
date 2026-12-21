(() => {
  const { pool, reserve, contracts } = window.STRATUMV2_ARKADE_DATA;
  const $ = id => document.getElementById(id);
  const number = n => n.toLocaleString('en-US');
  const net = pool.reward - pool.fee;
  const shares = pool.ledger.credits;
  const sats = n => number(n) + ' sats';
  const blockStages = [
    {
      title: 'The pool sends jobs',
      text: 'Three simulated rigs connect through the reference translators. Each gets its own Stratum V2 channel to the same pool. The pool sends work based on a Bitcoin Core block template.',
      metric: 'Reference pool', total: '3 channels',
      caption: 'The rigs speak Stratum V1 to their translators. The translators speak Stratum V2 to the pool.',
      link: 'See the pool integration', target: '#integration',
    },
    {
      title: 'Each share earns a credit',
      text: 'A share proves a miner did work. After the pool accepts it, the adapter sends the same work to Arkade. ShareLedger checks the job and proof of work, then credits that miner once.',
      metric: number(pool.ledger.poolShares) + ' accepted by SRI', total: number(shares) + ' Arkade credits',
      caption: number(pool.ledger.extraBitcoinTxs) + ' Bitcoin transactions for accounting. The chain tip and mempool stayed unchanged.',
      link: 'Read ShareLedger.ark', contract: 'share-ledger',
    },
    {
      title: 'Workers check the split',
      text: 'The adapter divides the reward by credited work and commits the split to one spendable coinbase output. Each worker checks that output in a fresh job before mining.',
      metric: 'Share of the net reward', total: sats(net),
      caption: 'The split reserves ' + sats(pool.fee) + ' for boarding. ' + pool.finder + ' finds the block, and SRI submits it to Bitcoin Core.',
      link: 'Inspect the payout record', target: 'reports/pool.html',
    },
    {
      title: 'The reward moves to Arkade',
      text: 'Bitcoin requires a 100-block wait before the coinbase can be spent. The demo mines those blocks locally. Boarding moves the mature reward into one shared offchain balance, called a VTXO.',
      metric: 'Bitcoin regtest', total: '1 shared VTXO',
      caption: sats(pool.reward) + ' reward − ' + sats(pool.fee) + ' boarding fee = ' + sats(net) + ' for miners.',
      link: 'Read ClaimBoard.ark', contract: 'claim-board',
    },
    {
      title: 'Miners claim independently',
      text: 'Each miner signs once for their amount and destination. Arkade pays that miner and leaves the rest available to the others. The pool never signs a claim.',
      metric: 'Miner balances', total: pool.rows.filter(row => row.claim).length + ' of 3 claimed',
      caption: pool.withdrawnBy + ' also withdrew to Bitcoin in a separate exit test. Select a miner to inspect their payment.',
      link: 'Read Claims.ark', contract: 'claims',
    },
  ];

  const first = reserve.rows[0];
  const initial = reserve.balance + reserve.rows.reduce((sum, row) => sum + row.amount, 0);
  const reserveStages = [
    {
      title: 'The pool sends jobs',
      text: 'Two rigs receive different jobs through the reference pool’s translators. The pool keeps its usual Bitcoin payout address. Miner payments come from a separate balance on Arkade.',
      metric: 'Reference pool', total: '2 channels',
      caption: 'Each rig gets one eligible job in this run. Both jobs use the same difficulty.',
      link: 'See the pool integration', target: '#integration',
    },
    {
      title: 'The pool funds a reserve',
      text: 'Before the rigs start hashing, the pool locks ' + sats(initial) + ' on Arkade. The contract ties each job to its miner’s payout address and sets a price per share.',
      metric: 'Rate per share', total: sats(first.amount),
      caption: 'This demo authorizes two payments. The contract needs no pool signature after funding.',
      link: 'Read ReserveLedger.ark', contract: 'reserve',
    },
    {
      title: 'Rig 01 proves its work',
      text: 'The first rig submits a share. The reference pool accepts it. The adapter sends the same work to Arkade, where the contract checks the job, proof of work and payout address.',
      metric: 'Shares submitted', total: '1 share',
      caption: 'The job was committed before mining. Anyone with the proof can submit it, and only the assigned miner can receive the payment.',
      link: 'See the proof checks', contract: 'reserve',
    },
    {
      title: 'Rig 01 gets paid',
      text: 'The Arkade operator signs the payment. Rig 01 receives ' + sats(first.amount) + ' in its own offchain output. The same transaction marks the job used and returns the change to the reserve.',
      metric: 'Paid so far', total: sats(first.amount),
      caption: sats(initial) + ' funded − ' + sats(first.amount) + ' paid = ' + sats(initial - first.amount) + ' remaining.',
      link: 'Read the payment rule', contract: 'reserve',
    },
    {
      title: 'Two shares, two payments',
      text: 'Rig 02 submits its own valid share and gets paid from the updated balance. Neither rig found a block. Both payments were spendable on Arkade without waiting for coinbase maturity.',
      metric: 'Total paid', total: sats(initial - reserve.balance),
      caption: 'Select a rig to inspect its payment. The remaining ' + sats(reserve.balance) + ' stay locked after both job slots are used.',
      link: 'Read the reserve contract', contract: 'reserve',
    },
  ];
  let prefunded;
  let stages;
  const tabs = [...document.querySelectorAll('.stages button')];
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let stage = 0;
  let timer;
  function reveal(element) {
    if (!reduced.matches) element.animate([
      { opacity: .35, transform: 'translateY(6px)' },
      { opacity: 1, transform: 'translateY(0)' },
    ], { duration: 360, easing: 'ease-out' });
  }

  function reserveRows() {
    const balance = [0, initial, initial, initial - first.amount, reserve.balance][stage];
    const entries = reserve.rows.map((rig, i) => {
      const paid = stage >= 3 + i;
      const label = paid ? sats(rig.amount) : stage === 0 ? 'Job received'
        : stage === 2 && i === 0 ? '1 valid share' : 'Job funded';
      const width = stage === 0 ? 100 : paid ? 100 * rig.amount / initial : 0;
      return [rig.name, label, width];
    });
    entries.push(['Reserve', stage ? sats(balance) : 'Awaiting funds', 100 * balance / initial]);
    return entries;
  }

  function showRows() {
    const rows = $('rows');
    rows.dataset.stage = stage;
    rows.classList.toggle('prefunded', prefunded);
    rows.replaceChildren();
    const entries = prefunded ? reserveRows() : stage === 3 ? [
      ['Mined', '#' + pool.height, 0],
      ['Mature', '#' + (pool.height + 100), 100],
      ['Boarded', '#' + pool.batchHeight, pool.batchHeight - pool.height],
    ] : pool.rows.map(row => {
      const portion = row.shares / shares;
      const label = [
        'Job received',
        row.shares + (row.shares === 1 ? ' share' : ' shares'),
        (portion * 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%',
        '',
        sats(row.amount),
      ][stage];
      return [row.name, label, stage === 0 ? 100 : portion * 100];
    });
    entries.forEach(([name, value, width], i) => {
      const rig = (prefunded ? reserve : pool).rows[i];
      const receipt = stage === 4 && rig;
      const row = document.createElement(receipt ? 'button' : 'div');
      row.className = 'rig';
      row.innerHTML = '<strong></strong><div class="track" aria-hidden="true"><i></i></div><span></span>';
      row.firstChild.textContent = name;
      row.lastChild.textContent = value;
      if (receipt) row.onclick = () => {
        $('miner').textContent = rig.name;
        $('calculation').textContent = prefunded
          ? '1 valid share × ' + sats(rig.amount) + ' = ' + sats(rig.amount)
          : rig.shares + ' of ' + shares + ' shares × ' + sats(net) + ' = ' + sats(rig.amount);
        $('payment').textContent = rig.claim;
        $('receipt').showModal();
      };
      rows.append(row);
      const bar = row.querySelector('i');
      const scale = !prefunded && stage === 3 ? 100 / (pool.batchHeight - pool.height) : 1;
      bar.style.width = width * scale + '%';
      if (!reduced.matches) bar.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }],
        { delay: i * 95, duration: 600, easing: 'ease-out', fill: 'backwards' });
    });
  }

  function updateControls() {
    $('toggle').querySelector('span').textContent = timer ? 'Pause' : stage === stages.length - 1 ? 'Replay' : 'Play';
    $('toggle').querySelector('use').setAttribute('href', timer ? '#pause' : '#play');
    $('back').disabled = stage === 0;
    $('forward').disabled = stage === stages.length - 1;
  }
  function show(index, playing = false) {
    clearTimeout(timer);
    timer = null;
    stage = index;
    const step = stages[index];
    tabs.forEach((tab, i) => {
      if (index === i) tab.setAttribute('aria-current', 'step');
      else tab.removeAttribute('aria-current');
    });
    $('counter').textContent = 'Step ' + (index + 1) + ' of ' + stages.length;
    $('title').textContent = step.title;
    $('description').textContent = step.text;
    $('inspect').href = step.target || '#contracts';
    $('inspect').textContent = step.link;
    $('metric').textContent = step.metric;
    $('total').textContent = step.total;
    $('caption').textContent = step.caption;
    showRows();
    reveal(document.querySelector('.explain'));
    if (playing && index < stages.length - 1) timer = setTimeout(() => show(index + 1, true), 7500);
    updateControls();
  }
  function pause() {
    clearTimeout(timer);
    timer = null;
    updateControls();
  }
  $('toggle').onclick = () => timer ? pause() : show(stage === stages.length - 1 ? 0 : stage, true);
  $('watch').onclick = () => show(0, true);
  $('back').onclick = () => show(stage - 1);
  $('forward').onclick = () => show(stage + 1);
  $('inspect').onclick = () => {
    pause();
    if (stages[stage].contract) selectRule(stages[stage].contract);
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  tabs.forEach((button, i) => button.onclick = () => show(i));
  const rules = {
    reserve: 'Check the proof for an unused job. Pay exactly 1,000 sats to its assigned miner, mark it used and keep the change in the same reserve contract.',
    'share-ledger': 'Match the work to a miner and an unused job slot. Credit it once and preserve the ledger balance.',
    'claim-board': 'Check that the matured reward, less the fee, goes to the agreed claim contract with the exact list of unpaid balances committed by its root.',
    claims: 'Verify the miner’s signature, pay the exact amount to their chosen address and remove that claim from the unpaid balances.',
  };
  const buttons = [...document.querySelectorAll('[data-contract]')];
  function selectRule(id) {
    const contract = contracts.find(entry => entry.id === id);
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.contract === id)));
    $('rule').textContent = rules[id];
    $('file').href = 'https://github.com/ArkLabsHQ/stratumv2-arkade/blob/main/' + contract.file;
    $('file').textContent = contract.file + ' ↗';
    const code = $('code');
    code.replaceChildren();
    for (const token of contract.source.split(/(\b(?:pragma|contract|function|require|let|if|else|for|in|tapscript|hash256|checkSigFromStack)\b)/)) {
      if (/^[a-zA-Z0-9]+$/.test(token)) {
        const keyword = document.createElement(token.startsWith('check') || token === 'hash256' ? 'em' : 'b');
        keyword.textContent = token;
        code.append(keyword);
      } else code.append(token);
    }
    code.parentElement.scrollTo(0, 0);
    reveal(code.parentElement);
  }
  buttons.forEach(button => button.onclick = () => selectRule(button.dataset.contract));
  const modelButtons = [...document.querySelectorAll('[data-model]')];
  const blockLabels = tabs.map(tab => tab.lastChild.textContent);
  const reserveLabels = ['Connect', 'Fund reserve', 'Prove work', 'Pay first rig', 'Pay second rig'];
  const image = document.querySelector('.illustration');
  const blockAlt = image.alt;

  function chooseModel(model) {
    const next = model === 'reserve';
    if (prefunded === next) return;
    prefunded = next;
    stages = prefunded ? reserveStages : blockStages;
    modelButtons.forEach(button => button.setAttribute('aria-pressed', String(
      (button.dataset.model === 'reserve') === prefunded)));
    tabs.forEach((tab, i) => { tab.lastChild.textContent = (prefunded ? reserveLabels : blockLabels)[i]; });
    image.alt = prefunded ? 'An Arkade reserve sends a fixed payout to each of two mining rigs.' : blockAlt;
    // Use separate URLs for SVG views so a cached fragment always redraws.
    const still = prefunded ? 'assets/pool-still.svg?view=reserve#reserve-still' : 'assets/pool-still.svg?view=block#still';
    const animated = prefunded ? 'assets/pool.svg?payout=reserve#reserve' : 'assets/pool.svg';
    const source = document.querySelector('picture source');
    if (source.srcset !== still) source.srcset = still;
    if (image.getAttribute('src') !== animated) image.src = animated;
    reveal(image);
    $('report').href = prefunded ? 'reports/reserve.html' : 'reports/pool.html';
    $('scale').hidden = prefunded;
    $('command').textContent = prefunded ? 'npm run demo:reserve' : 'npm run demo';
    $('instructions').textContent = prefunded
      ? 'Watch the pool fund 20,000 sats and pay each of two rigs 1,000 sats in the local dashboard. The report stays available after shutdown.'
      : 'Watch three miners claim their share of a block reward in the local dashboard. The report stays available after shutdown.';
    $('block-options').hidden = prefunded;
    $('reserve-options').hidden = !prefunded;
    show(0);
    selectRule(prefunded ? 'reserve' : 'share-ledger');
  }
  function loadModel() {
    chooseModel(new URL(location.href).searchParams.get('payout'));
  }
  modelButtons.forEach(button => button.onclick = () => {
    const model = button.dataset.model;
    chooseModel(model);
    const url = new URL(location.href);
    if (model === 'reserve') url.searchParams.set('payout', model);
    else url.searchParams.delete('payout');
    if (url.protocol !== 'file:') history.replaceState(null, '', url);
  });
  if (location.protocol !== 'file:') window.addEventListener('popstate', loadModel);
  loadModel();

  for (const button of document.querySelectorAll('[data-copy]')) {
    button.onclick = async () => {
      const source = $(button.dataset.copy);
      const label = button.querySelector('span');
      try {
        await navigator.clipboard.writeText(source.textContent);
        label.textContent = 'Copied';
      } catch {
        const range = document.createRange();
        range.selectNodeContents(source);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        label.textContent = 'Selected';
      }
      setTimeout(() => { label.textContent = 'Copy'; }, 1800);
    };
  }
})();
