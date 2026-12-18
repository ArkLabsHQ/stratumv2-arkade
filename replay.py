"""Replay the captured application messages and signatures without miner keys or RPC."""

import json
import subprocess
import sys
from contextlib import closing
from copy import deepcopy
from dataclasses import replace
from hashlib import sha256
from pathlib import Path

from pool import (BLOCK_TARGET, Contracts, Offer, Peer, ROOT, Share, ZERO, claim_round,
                  check, display, hash256)
from regtest import VM, build_vm, vm_checks


def verify_many_policy(coin, txid):
    outputs = coin['outputs']
    h = sha256(b'sv2/arkade/payouts/v1').digest()
    for o in outputs:
        script = bytes.fromhex(o['script'])
        check(script[:2] == b'\x51\x20' and len(script) == 34, 'wrong witness program')
        h = sha256(h + script[2:] + o['amount'].to_bytes(8, 'little')).digest()
    check(h.hex() == coin['payoutHash'], 'wrong payout digest')
    req = {k: coin[k] for k in ('script', 'coin', 'amount', 'leaf', 'control', 'operator')}
    transfer, redirect = deepcopy(outputs), deepcopy(outputs)
    transfer[0]['amount'] -= 1
    transfer[-1]['amount'] += 1
    redirect[-1]['script'] = '5120' + coin['operator']
    for name, pays in [('exact', outputs), ('transfer', transfer), ('redirect', redirect),
                       ('omit', outputs[:-1]), ('duplicate', outputs + outputs[:1]),
                       ('reorder', outputs[::-1])]:
        data = dict(req, outputs=pays, txid=txid, vout=0)
        outcome = json.loads(subprocess.check_output([VM], input=json.dumps(data), text=True))
        check(outcome['accepted'] == (name == 'exact'), 'unexpected VM result for ' + name)
    print('Arkade VM accepted the exact vector and refused five mutations', flush=True)


def audit_claims(folder):
    results = json.loads(subprocess.check_output(['node',str(ROOT/'claim-audit.mjs'),str(folder)]))
    requests = results['requests']
    batch = [*requests,dict(requests[0], dropParentPacket=True)]
    raw = subprocess.check_output([VM,'claims'],input=''.join(json.dumps(r)+'\n' for r in batch),text=True)
    entries = [json.loads(row) for row in raw.splitlines()]
    check(len(entries)==len(batch),'incomplete VM replay')
    for i,entry in enumerate(entries[:-1]):
        check(entry['accepted'] and entry['signaturesVerified'],f'claim {i} failed: {entry}')
    check(not entries[-1]['accepted'] and 'OP_INSPECTINPUTPACKET' in entries[-1]['reason'],
          'missing state must fail closed')
    print(len(requests),'verified claims with signed checkpoints, empty final balance,',
          results['ancestors'],'ancestors totaling',results['totalVb'],'vB from a',
          results['leafVb'],'vB leaf',flush=True)
    return results


def check_template(t, verifier):
    layer = [ZERO]
    for tx in t['transactions']:
        check(verifier.call('txid', raw=tx['data']) == tx['txid'], 'incorrect transaction ID')
        wtxid = hash256(bytes.fromhex(tx['data']))
        check(display(wtxid) == tx['hash'], 'incorrect witness transaction ID')
        layer.append(wtxid)
    while len(layer) > 1:
        if len(layer) % 2:
            layer.append(layer[-1])
        layer = [hash256(a + b) for a, b in zip(layer[::2], layer[1::2])]
    check('6a24aa21a9ed' + hash256(layer[0] + ZERO).hex() == t['default_witness_commitment'],
          'incorrect witness commitment')


def replay(record, verifier, recovery=None):
    offline = 'mode' in record
    if offline:
        mode = record['mode']
        delegate = record['info']['delegate'] if mode in ('guarded','many','claims') else None
        peer = Peer(verifier,record['info']['operator'],mode,delegate,len(record['window']))
    else:
        peer = Peer(verifier, record['operator'], record['profile'])
    anchor = None
    diversion_checked = False
    for row in record['shares']:
        t = row['template']
        check_template(t, verifier)
        if anchor:
            check((t['height'], t['previousblockhash']) == anchor, 'discontinuous Bitcoin template')
        offer = Offer(bytes.fromhex(row['parent'])[::-1], row['miner'],
                      bytes.fromhex(row['job']), bytes.fromhex(row['prev']))
        p = peer.inspect(t, offer)
        if not offline and t['transactions'] and not diversion_checked:
            bad = replace(offer, job=bytes.fromhex(record['diversion']['job']))
            try:
                peer.inspect(t, bad)
            except ValueError as exc:
                check(str(exc) == record['diversion']['miner'], 'unexpected refusal')
                diversion_checked = True
            else:
                raise ValueError('diversion accepted')
        share = Share(offer, tuple(row.get('signatures', ())), bytes.fromhex(row['submit']))
        work = peer.accept(t, share)
        check(work.header.hex() == row['header'], 'header mismatch')
        check(display(hash256(work.coinbase)) == row['txid'], 'wrong coinbase')
        check((work.value <= BLOCK_TARGET) == row['block'], 'target mismatch')
        anchor = ((t['height'] + 1, display(work.digest)) if row['block']
                  else (t['height'], t['previousblockhash']))
    check((offline or diversion_checked) and row['block'] and row['txid'] == record['txid']
          and t['height'] == record['height'], 'missing winning block')
    if offline:
        expected = dict(operator=peer.operator,delegate=delegate,mode=mode,members=p.groups[0])
        if mode=='claims':
            expected['round'] = claim_round(t,offer.parent,offer.miner,peer.window_size)
        check(expected == record['params'] and list(p.window) == record['window']
              and p.coins == (record['coin'],) and display(work.digest) == record['blockhash'],
              'wrong offline settlement')
        if mode == 'many':
            check(len(p.window) == peer.window_size and len(p.groups[0]) == 100,
                  'expected full 100-miner window')
            check(len(recovery['payouts']) == 2, 'missing independent exits')
            verify_many_policy(record['coin'],record['txid'])
            print(len(record['shares']), 'verified shares and 100 distinct rewarded miners',flush=True)
        audit = 'manyaudit.mjs' if mode == 'many' else 'audit.mjs'
        subprocess.run(['node',str(ROOT/audit)],text=True,check=True,
                       input=json.dumps(dict(record=record,recovery=recovery)))
        return
    check(list(p.window) == record['window'] and list(p.coins) == record['contracts']
          and list(p.groups) == record['groups'], 'wrong payout vector')
    for j, (coin, sigs, raw, txid, intent) in enumerate(zip(
            p.coins, record['exitSignatures'], record['exits'], record['exitTxids'],
            record['intents'], strict=True)):
        if len(p.groups[j]) == 2:
            check(sigs == row['signatures'], 'different pre-signed exit')
        params = dict(p.input(j), txid=row['txid'])
        check(verifier.call('verify', signatures=sigs, **params) == raw, 'exit mismatch')
        check(verifier.call('txid', raw=raw) == txid, 'exit txid mismatch')
        vm = vm_checks(coin, row['txid'], j, intent['proof'], intent['missing'])
        check(vm == intent['vm'], 'intent mismatch')
    print(record['profile'], len(record['shares']), 'verified shares, payout in sats',
          [m['amount'] for group in p.groups for m in group])


if __name__ == '__main__':
    directory = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'evidence'
    legacy = (directory / 'pair.json').is_file()
    offline = (directory / 'delegated.json').is_file()
    many = (directory / 'many.json').is_file()
    claims = (directory / 'claims.json').is_file()
    check(legacy or offline or many or claims,'missing evidence')
    if legacy or many or claims:
        build_vm()
    with closing(Contracts()) as public_verifier:
        if claims:
            data = json.loads((directory/'claims.json').read_text())
            check(data['mode']=='claims','wrong claim profile')
            replay(data,public_verifier)
            audit_claims(directory)
        if many:
            data = json.loads((directory/'many.json').read_text())
            check(data['mode'] == 'many', 'wrong multi-miner profile')
            replay(data, public_verifier, json.loads((directory/'many-recovery.json').read_text()))
        for mode in (('pair', 'solo') if legacy else ()):
            data = json.loads((directory / (mode + '.json')).read_text())
            check(data['profile'] == mode, 'wrong profile')
            replay(data, public_verifier)
        if offline:
            for mode in ('delegated','guarded'):
                data = json.loads((directory / (mode+'.json')).read_text())
                check(data['mode'] == mode,'unexpected mode')
                recovery = (json.loads((directory/'guarded-recovery.json').read_text())
                            if mode == 'guarded' else None)
                replay(data, public_verifier, recovery)
