"""Mine a shared coinbase with public payout keys and board through a local arkd."""
import json
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from decimal import Decimal
from pathlib import Path
from struct import pack
from urllib.request import urlopen

from pool import BLOCK_TARGET, Contracts, Peer, ROOT, WINDOW, check, display, hash256, output
from regtest import save
from stack import create, settings, stack

PAYEES = ('6066ad1fa1091abf1b9b616d0bc6d884adfd381042feecb99c881dda6ebdbca1',
          '8a0cc968fa25555763338dc9b5fd390f6846838e21a3a9c0fcf619d01dced70f')


class Lab:
    def __init__(self, path):
        env = settings(path)
        self.project = path.name
        self.node = env['REGTEST_CONTAINER_PREFIX'] + 'bitcoin'
        self.url = 'http://127.0.0.1:' + env['ARKD_PORT']
        self.explorer = 'http://127.0.0.1:' + env['MEMPOOL_WEB_PORT'] + '/api'
        self.folder = Path(tempfile.mkdtemp(prefix='offline-', dir=ROOT / 'run'))
        self.info = self.ark('info')
        check(self.rpc('getblockchaininfo')['chain'] == 'regtest', 'wrong network')
        print(self.folder, self.info, flush=True)

    def rpc(self, method, *args):
        params = [x if isinstance(x,str) else json.dumps(x) for x in args]
        reply = subprocess.check_output(['docker','exec',self.node,'bitcoin-cli','-regtest',
                    '-rpcuser=admin1','-rpcpassword=123',method,*params], text=True, timeout=60).strip()
        return json.loads(reply, parse_float=Decimal) if reply.startswith(('{','[')) else reply

    def ark(self, action, **args):
        req = dict(action=action, url=self.url, **args)
        result = subprocess.check_output(['node',str(ROOT/'board.mjs')], input=json.dumps(req),
                                         text=True, timeout=140)
        return json.loads(result.strip().splitlines()[-1])

    def mine(self, mode):
        delegate = self.info['delegate'] if mode == 'guarded' else None
        operator = self.info['operator']
        log = []
        with ExitStack() as cleanup:
            peers = []
            for key in (*PAYEES, None):
                public = Contracts()
                cleanup.callback(public.close)
                public.key = key
                peers.append(Peer(public, operator, mode, delegate))
            for i in range(50):
                t = self.rpc('getblocktemplate', {'rules':['segwit']})
                miner = peers[(0,0,1,0)[i % WINDOW]]
                plan = miner.plan(t, miner.sdk.key)
                offer = plan.offer
                for peer in peers:
                    peer.inspect(t,offer)
                share = miner.work(t, offer, (), pack('<I', i+1))
                work = miner.accept(t, share)
                for peer in peers:
                    if peer != miner:
                        check(peer.accept(t, share) == work and peer.tip == miner.tip, 'divergent peers')
                win = work.value <= BLOCK_TARGET
                txid = display(hash256(work.coinbase))
                log.append(dict(parent=display(offer.parent), miner=offer.miner, job=offer.job.hex(),
                                prev=offer.prev.hex(), submit=share.submit.hex(), header=work.header.hex(),
                                template=t, block=win, txid=txid))
                print(mode,i+1,t['height'],'block' if win else 'share',txid[:12],flush=True)
                if not win:
                    continue
                check(not self.rpc('submitblock',work.block(t).hex()),'block refused')
                check(self.rpc('getbestblockhash') == display(work.digest),'unexpected best block')
                if i+1 < WINDOW:
                    continue
                check(len(plan.coins)==1 and len(plan.groups[0])==2,'expected one shared coin')
                return dict(mode=mode, info=self.info, shares=log, txid=txid, height=t['height'],
                            window=plan.window, coin=plan.coins[0], blockhash=display(work.digest),
                            params=dict(operator=operator,mode=mode,delegate=delegate,members=plan.groups[0]))
        raise RuntimeError('no winner in lab')

    def advance(self, height):
        count = height - int(self.rpc('getblockcount'))
        if count > 0:
            self.rpc('-generate',count)
        for _ in range(120):
            with urlopen(self.explorer+'/blocks/tip/height', timeout=6) as reply:
                if int(reply.read()) >= height:
                    return
            time.sleep(1)
        raise TimeoutError('explorer has not synced')

    def settle(self, record):
        coin, txid, mode = record['coin'],record['txid'],record['mode']
        self.advance(record['height']+100)
        status = self.rpc('gettxout',txid,0)
        check(status['coinbase'] and status['confirmations'] >= 101, 'need mature coinbase')
        check(status['scriptPubKey']['hex'] == coin['coin'] and
              status['value'] * 100_000_000 == coin['amount'], 'wrong coin')
        print('Boarding',mode,txid,status['confirmations'],flush=True)
        batch = self.ark('settle',params=record['params'],coin=coin,txid=txid,vout=0,
                         backup=str(self.folder/(mode+'-tree.json')))
        save(self.folder/(mode+'-batch.json'),batch)
        commitment = batch['commitment']
        print('Batch',commitment,flush=True)
        block = self.rpc('-generate',1)['blocks'][0]
        tx = self.rpc('getrawtransaction',commitment,True,block)
        spend = [x for x in tx['vin'] if x.get('txid')==txid and x.get('vout')==0]
        check(len(spend)==1 and int(tx['confirmations'])>=1, 'batch did not spend the coinbase')
        witness = spend[0]['txinwitness']
        check(witness[-2:]==[coin['leaf'],coin['control']], 'wrong board leaf')
        check(len(witness)==(4 if mode in ('guarded','many','claims') else 3), 'wrong signature count')
        check(not self.rpc('gettxout',txid,0), 'coinbase not consumed')
        payouts = self.ark('index',coin=coin,saved=batch['saved'])
        check(sum(v['value'] for v in payouts) + batch['minimum']==coin['amount'], 'lost sats')
        funding = [self.rpc('getrawtransaction',x['txid']) for x in tx['vin']]
        record.update(batch=batch, confirmedIn=block, commitmentHex=tx['hex'], witness=witness,
                      vtxos=payouts, prevTransactions=funding)
        save(self.folder/(mode+'.json'),record)
        print(mode,'confirmed with',len(witness)-2,'signature(s)',[v['value'] for v in payouts],flush=True)

    def disconnect(self):
        names = [self.project + '-' + n for n in ('arkd','arkd-signer','arkd-wallet')]
        subprocess.run(['docker','stop',*names], check=True)
        states = subprocess.check_output(['docker','inspect','--format','{{.State.Running}}',*names],
                                         text=True).split()
        check(states == ['false']*3, 'operator still running')

    def recover(self, record):
        parent, = record['batch']['saved']
        tx = self.rpc('decoderawtransaction',parent['raw'])
        check(tx['vout'][-1]['scriptPubKey']['hex']=='51024e73','expected P2A')
        anchor = len(tx['vout'])-1
        sponsor, = self.rpc('listunspent',1,9999999,[],True,{'maximumCount':1})
        child = pack('<IB',3,2)
        for txid,vout in ((parent['txid'],anchor),(sponsor['txid'],sponsor['vout'])):
            child += bytes.fromhex(txid)[::-1] + pack('<IBI',vout,0,0xfffffffd)
        change = bytes.fromhex(sponsor['scriptPubKey'])
        child += b'\x01' + output(int(sponsor['amount']*100_000_000)-5000,change) + bytes(4)
        signed = self.rpc('signrawtransactionwithwallet',child.hex(),
                          [dict(txid=parent['txid'],vout=anchor,scriptPubKey='51024e73',amount=0)])
        package = self.rpc('submitpackage',[parent['raw'],signed['hex']])
        check(package['package_msg']=='success',package)
        first = self.rpc('-generate',1)['blocks'][0]
        payouts = []
        for label,v in zip(('A','B'),record['vtxos'],strict=True):
            utxo = self.rpc('gettxout',v['txid'],v['vout'])
            check(utxo['confirmations']==1 and utxo['scriptPubKey']['hex']==v['script']
                  and utxo['value']*100_000_000==v['value'],'unrolled value mismatch')
            owner = Contracts(label)
            try:
                payout = owner.call('recover',operator=record['info']['operator'],**v)
            finally:
                owner.close()
            check(self.rpc('testmempoolaccept',[payout['raw']])[0].get('reject-reason') ==
                  'non-BIP68-final','CSV should still hold')
            payouts.append(payout)
        self.rpc('-generate',4)
        for p in payouts:
            check(self.rpc('sendrawtransaction',p['raw']) == p['txid'],'unexpected exit')
        final = self.rpc('-generate',1)['blocks'][0]
        for p in payouts:
            coin = self.rpc('gettxout',p['txid'],0)
            check(coin['confirmations']==1 and coin['scriptPubKey']['hex']==p['script']
                  and coin['value']*100_000_000==p['amount'],'unconfirmed withdrawal')
        evidence = dict(mode=record['mode'], treeTxid=parent['txid'], sponsor=signed['hex'],
                        package=package['package_msg'], unrolledIn=first, payouts=payouts, confirmedIn=final)
        save(self.folder/(record['mode']+'-recovery.json'),evidence)
        print(record['mode'],'operator down, both withdrawals confirmed',final,flush=True)


def run(folder):
    lab = Lab(folder)
    if int(lab.rpc('getblockcount')) < 300:
        lab.advance(300)
    for mode in ('delegated','guarded'):
        record = lab.mine(mode)
        save(lab.folder/(mode+'-winning.json'),record)
        lab.settle(record)
    lab.disconnect()
    lab.recover(record)


if __name__ == '__main__':
    if len(sys.argv)>1:
        run(Path(sys.argv[1]).resolve())
    else:
        folder = create()
        try:
            stack(folder,'start')
            run(folder)
        finally:
            stack(folder,'stop')
