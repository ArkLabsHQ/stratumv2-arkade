"""Mine actual SV2 shares and exercise Bitcoin exits with a disposable Core node."""
import json
import os
import subprocess
import tempfile
import time
from contextlib import contextmanager, ExitStack
from copy import deepcopy
from dataclasses import replace
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
from struct import pack

import sv2
from pool import (BLOCK_TARGET, Contracts, EXTRA, Peer, ROOT, WINDOW, check,
                  display, hash256, output, reconstruct)

IMAGE = 'btcpayserver/bitcoin:32.1'
VM = ROOT / '.bin' / ('arkvm.exe' if os.name == 'nt' else 'arkvm')
FAUCET = '0020' + sha256(b'\x51').hexdigest()
BLOCK_FEE = 12_345


@contextmanager
def core():
    cid = subprocess.check_output([
        'docker', 'run', '--rm', '-d', '--network', 'none', '--entrypoint', 'bitcoind',
        IMAGE, '-regtest', '-datadir=/tmp', '-listen=0', '-disablewallet', '-printtoconsole',
    ], text=True).strip()

    def rpc(method, *args):
        env = ['docker', 'exec', cid, 'bitcoin-cli', '-regtest', '-datadir=/tmp',
               '-rpcwait', '-rpcwaittimeout=15', method]
        params = [x if isinstance(x, str) else json.dumps(x) for x in args]
        reply = subprocess.check_output(env + params, text=True, timeout=35).strip()
        if reply.startswith(('{', '[')):
            return json.loads(reply, parse_float=Decimal)
        return reply

    try:
        check(rpc('getblockchaininfo')['chain'] == 'regtest', 'expected isolated regtest')
        yield rpc
    finally:
        subprocess.run(['docker', 'stop', cid], check=True, stdout=subprocess.DEVNULL)


def generate(rpc, n):
    return rpc('generatetodescriptor', n, 'raw(' + FAUCET + ')') if n else []


def add_fee(rpc, block):
    first = rpc('getblock', block)['tx'][0]
    prev = bytes.fromhex(first)[::-1] + bytes(4)
    raw = bytes.fromhex('02000000000101') + prev + bytes.fromhex('00ffffffff01')
    raw += output(5_000_000_000 - BLOCK_FEE, bytes.fromhex(FAUCET))
    raw += bytes.fromhex('01015100000000')
    return rpc('sendrawtransaction', raw.hex())


def vm_checks(coin, txid, index, proof, missing):
    check(proof and missing, 'missing registration PSBT')
    req = {k: coin[k] for k in ('script', 'coin', 'amount', 'outputs', 'leaf', 'control', 'operator')}
    req.update(txid=txid, vout=index)

    def evaluate(outputs, signed=''):
        request = dict(req, outputs=outputs, proof=signed)
        reply = subprocess.check_output([VM], input=json.dumps(request), text=True)
        return json.loads(reply)

    good = req['outputs']
    bad = deepcopy(good)
    bad[0]['amount'] -= 1
    if len(bad) == 2:
        bad[1]['amount'] += 1
    redirect = deepcopy(good)
    redirect[0]['script'] = '5120' + req['operator']
    outcomes = dict(correct=evaluate(good, proof), missingMiner=evaluate(good, missing),
                    oneSat=evaluate(bad), redirect=evaluate(redirect),
                    extraOutput=evaluate(good + good[:1]))
    check([o['accepted'] for o in outcomes.values()] == [True, False, False, False, False], outcomes)
    check('signature' in outcomes['missingMiner']['reason'], outcomes)
    return outcomes


def register_proofs(record, wallets):
    signers = {s.key: s for s in wallets}
    intents = []
    for j, (group, coin) in enumerate(zip(record['groups'], record['contracts'])):
        params = dict(members=group, txid=record['txid'], vout=j, operator=record['operator'])
        parts = [signers[m['key']].call('intent', **params) for m in group]
        proof, missing = [wallets[0].call('combine', parts=p, **params) for p in (parts, parts[:-1])]
        vm = vm_checks(coin, record['txid'], j, proof, missing)
        intents.append(dict(proof=proof, missing=missing, vm=vm))
    record['intents'] = intents


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', encoding='utf8') as f:
        json.dump(data, f, indent=2)
        f.write('\n')
        f.flush()
        os.fsync(f.fileno())


def diversion_test(rpc, miner, t, plan):
    job = sv2.decode(plan.offer.job)
    redirected = job.coinbase_tx_suffix.replace(bytes.fromhex(plan.coins[0]['coin']),
                                                bytes.fromhex('5120' + miner.operator), 1)
    bad = replace(job, coinbase_tx_suffix=redirected)
    offer = replace(plan.offer, job=sv2.encode(bad))
    try:
        miner.inspect(t, offer)
    except ValueError as exc:
        refusal = str(exc)
        check('differs' in refusal, refusal)
    else:
        raise RuntimeError('miner accepted diverted job')
    submit = sv2.SubmitSharesExtended(1, 0, job.job_id, 0, t['curtime'], job.version, EXTRA)
    candidate = reconstruct(offer, sv2.encode(submit)).block(t)
    response = rpc('getblocktemplate', dict(mode='proposal', rules=['segwit'], data=candidate.hex()))
    check(not response, 'unexpected proposal error: ' + response)
    return dict(job=offer.job.hex(), miner=refusal, coreProposal='valid without PoW check')


def mine_profile(rpc, keys, operator, profile, source, folder):
    peers = {s.key: Peer(s, operator, profile) for s in keys}
    alice, bob = peers.values()
    log = []
    fee_tx = None
    diversion = None
    for i in range(32):
        if i == WINDOW - 1:
            fee_tx = add_fee(rpc, source)
        deadline = time.monotonic() + 20
        while True:
            t = rpc('getblocktemplate', {'rules': ['segwit']})
            if not fee_tx or any(x['txid'] == fee_tx for x in t['transactions']):
                break
            check(time.monotonic() < deadline, 'fee transaction absent from fresh Core template')
            time.sleep(0.5)
        miner = (alice, alice, bob, alice)[i % WINDOW]
        plan = miner.plan(t, miner.sdk.key)
        offer = plan.offer
        if fee_tx and not diversion:
            diversion = diversion_test(rpc, miner, t, plan)
        joint = len(plan.groups[0]) == 2
        sigs = ()
        paths = []
        if joint:
            sigs = tuple(peers[m['key']].sign(t, offer) for m in plan.groups[0])
            for label, peer in zip(('alice', 'bob'), peers.values()):
                checked = peer.inspect(t, offer)
                raw = peer.verify_exit(checked, sigs)
                path = folder / label / (plan.txid + '.json')
                save(path, dict(txid=plan.txid, raw=raw, outputs=checked.coins[0]['fallback']))
                paths.append(path)
            check(paths[0].read_bytes() == paths[1].read_bytes(), 'exit mismatch')

        extra = EXTRA if joint else pack('<I', i + 1)
        share = miner.work(t, offer, sigs, extra)
        work = alice.accept(t, share)
        check(bob.accept(t, share) == work and alice.tip == bob.tip, 'peer disagreement')
        txid = display(hash256(work.coinbase))
        won = work.value <= BLOCK_TARGET
        log.append(dict(parent=display(offer.parent), miner=offer.miner, job=offer.job.hex(),
                        prev=offer.prev.hex(), submit=share.submit.hex(), signatures=sigs,
                        header=work.header.hex(), block=won, txid=txid, height=t['height'],
                        template=t))
        print(profile, i + 1, 'block' if won else 'share', t['height'], txid[:12], flush=True)
        if not won:
            continue
        result = rpc('submitblock', work.block(t).hex())
        check(not result, 'block refused: ' + result)
        check(rpc('getbestblockhash') == display(work.digest), 'unexpected Bitcoin tip')
        if not fee_tx:
            continue
        check(len(t['transactions']) == 1 and t['transactions'][0]['txid'] == fee_tx
              and t['transactions'][0]['fee'] == BLOCK_FEE, 'fee transaction missing')
        check(len(set(plan.window)) == 2, 'expected both miners')
        exits = []
        signatures = []
        for j, c in enumerate(plan.coins):
            utxo = rpc('gettxout', txid, j)
            check(utxo['coinbase'] and utxo['value'] * 100_000_000 == c['amount']
                  and utxo['scriptPubKey']['hex'] == c['coin'], 'wrong coinbase')
            if joint:
                raw = json.loads(paths[0].read_text())['raw']
                signatures.append(sigs)
            else:
                owner = peers[plan.groups[j][0]['key']].sdk
                params = dict(plan.input(j), txid=txid)
                signatures.append([owner.call('sign', **params)])
                raw = owner.call('verify', signatures=signatures[-1], **params)
            exits.append(raw)
        return dict(profile=profile, operator=operator, shares=log, window=plan.window, diversion=diversion,
                    contracts=plan.coins, groups=plan.groups, exitSignatures=signatures,
                    exits=exits, height=t['height'], txid=txid)
    raise RuntimeError('no fee-paying win in demo')


def check_exits(rpc, record, wallets):
    height = record['height']
    exits = record['exits']
    checks = {}

    def inspect(age, raw):
        delta = height + age - 1 - int(rpc('getblockcount'))
        check(delta >= 0, 'test heights out of order')
        generate(rpc, delta)
        return rpc('testmempoolaccept', [raw])[0]

    # Core checks sequence locks before maturity. Disable sequence locks on a
    # throwaway copy so the test can observe maturity before witness checks.
    control = bytearray.fromhex(exits[0])
    check(control[44:48] == pack('<I', 120), 'unexpected sequence offset')
    control[44:48] = bytes.fromhex('ffffffff')
    for age in (99, 100, 119, 120):
        if age <= 100:
            checks['control' + str(age)] = inspect(age, control.hex())['reject-reason']
        verdict = inspect(age, exits[0])
        checks[str(age)] = verdict.get('reject-reason', 'allowed')
        check(verdict['allowed'] == (age == 120), verdict)
        if age == 100:
            register_proofs(record, wallets)
    check('premature' in checks['control99'] and 'script' in checks['control100']
          and 'non-BIP68-final' in checks['100'], checks)
    for raw, coin in zip(exits, record['contracts']):
        expected = coin['fallback']
        redirected = raw.replace(expected[0]['script'], '5120' + record['operator'], 1)
        refused = inspect(120, redirected)
        check(not refused['allowed'] and 'script' in refused['reject-reason'], refused)
        checks['redirect'] = refused['reject-reason']
        check(inspect(120, raw)['allowed'], 'original exit failed')
    ids = [rpc('sendrawtransaction', raw) for raw in exits]
    generate(rpc, 1)
    for txid, c in zip(ids, record['contracts']):
        for j, recipient in enumerate(c['fallback']):
            utxo = rpc('gettxout', txid, j)
            check(utxo['confirmations'] == 1 and utxo['value'] * 100_000_000 == recipient['amount']
                  and utxo['scriptPubKey']['hex'] == recipient['script'], 'exit not paid')
    record.update(exitTxids=ids, core=checks)
    print(record['profile'], 'verified', checks, flush=True)


def build_vm():
    VM.parent.mkdir(exist_ok=True)
    subprocess.run(['go', 'build', '-C', 'vm', '-o', str(VM), '.'], cwd=ROOT, check=True)


def main():
    build_vm()
    (ROOT / 'run').mkdir(exist_ok=True)
    folder = Path(tempfile.mkdtemp(dir=ROOT / 'run'))
    print(folder, flush=True)
    with core() as rpc, ExitStack() as stack:
        wallets = [Contracts(n) for n in ('A', 'B', 'O')]
        for c in wallets:
            stack.callback(c.close)
        blocks = generate(rpc, 105)
        for profile, source in zip(('pair', 'solo'), blocks):
            result = mine_profile(rpc, wallets[:2], wallets[2].key, profile, source, folder)
            check_exits(rpc, result, wallets[:2])
            save(folder / (profile + '.json'), result)
    print('Verified both profiles. Evidence in', folder)


if __name__ == '__main__':
    main()
