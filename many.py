"""One Arkade boarding UTXO for a 128-share window with 100 distinct miners."""
import json
import sys
from base64 import b64encode
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from struct import pack

from offline import Lab
from pool import BLOCK_TARGET, Contracts, MANY_WINDOW, Peer, ROOT, check, display, hash256, claim_round
from regtest import save
from stack import create, settings, stack
from manyexit import recover

LABELS = {k: label for label, k in json.loads((ROOT/'miners.json').read_text()).items()}


def mine(lab, folder, mode='many', payees=None, window=MANY_WINDOW):
    check(len(LABELS) == 100, 'expected 100 distinct payout keys')
    info, keys, log = lab.info, list(LABELS) if payees is None else list(payees), []
    check(1 <= len(keys) <= window, 'wrong number of payees')
    port = int(settings(folder)['BITCOIN_RPC_PORT'])
    with closing(HTTPConnection('127.0.0.1', port, timeout=30)) as rpc, closing(Contracts()) as sdk:
        def call(method, *args):
            payload = json.dumps(dict(jsonrpc='2.0', id=1, method=method, params=args))
            auth = 'Basic ' + b64encode(b'admin1:123').decode()
            rpc.request('POST','/',payload,{'Authorization':auth,'Content-Type':'application/json'})
            response = json.loads(rpc.getresponse().read())
            check(not response.get('error'), response.get('error'))
            return response['result']

        check(call('getblockchaininfo')['chain'] == 'regtest' and
              call('getbestblockhash') == lab.rpc('getbestblockhash'), 'unexpected node')
        peer = Peer(sdk, info['operator'], mode, info['delegate'], window)
        for i in range(window + 50):
            t = call('getblocktemplate', {'rules':['segwit']})
            sdk.key = keys[i % len(keys)]
            plan = peer.plan(t, sdk.key)
            offer = plan.offer
            check(len(plan.coins) == 1, 'expected a single spendable coinbase output')
            share = peer.work(t, offer, (), pack('<I', i+1))
            work = peer.accept(t, share)
            win = work.value <= BLOCK_TARGET
            txid = display(hash256(work.coinbase))
            log.append(dict(parent=display(offer.parent),miner=offer.miner,job=offer.job.hex(),
                            prev=offer.prev.hex(),submit=share.submit.hex(),header=work.header.hex(),
                            template=t,block=win,txid=txid))
            if i % 10 == 0 or i+1 >= window:
                print(i+1, 'shares', len(plan.groups[0]), 'miners, height', t['height'], flush=True)
            if not win:
                continue
            check(call('submitblock', work.block(t).hex()) is None, 'block refused')
            check(call('getbestblockhash') == display(work.digest), 'unexpected best block')
            if i+1 < window:
                continue
            check(len(plan.groups[0]) == len(keys), 'missing miner')
            params = dict(operator=info['operator'],mode=mode,delegate=info['delegate'],members=plan.groups[0])
            if mode=='claims':
                params['round'] = claim_round(t,offer.parent,offer.miner,window)
            return dict(mode=mode,info=info,shares=log,txid=txid,height=t['height'],
                        window=plan.window,coin=plan.coins[0],blockhash=display(work.digest),
                        params=params)
    raise RuntimeError('no winner in lab')


def run(folder):
    lab = Lab(folder)
    lab.advance(300)
    record = mine(lab,folder)
    save(lab.folder/'many-winning.json',record)
    lab.settle(record)
    lab.disconnect()
    recover(lab,record,[LABELS[m['key']] for m in record['params']['members']])


if __name__ == '__main__':
    if len(sys.argv)>1:
        run(Path(sys.argv[1]).resolve())
    else:
        folder=create()
        try:
            stack(folder,'start')
            run(folder)
        finally:
            stack(folder,'stop')
