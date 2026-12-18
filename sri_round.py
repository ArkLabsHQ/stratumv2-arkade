"""Transparent centralized scoring window built from actual SRI channel receipts."""
import json
import subprocess
from collections import Counter
from hashlib import sha256
from struct import pack

from pool import Contracts, FEE, ROOT, BLOCK_TARGET, SHARE_TARGET, split, check, hash256
from sri_miner import inspect, reconstruct

NAMES = ['Rig 01','Rig 02','Rig 03']
KEYS = list(json.loads((ROOT/'miners.json').read_text()).values())[:len(NAMES)]
MAX_TARGET = (1 << 256)-1


def digest(*parts):
    return sha256(b''.join(parts)).hexdigest()


class Receipts(Contracts):
    def __init__(self, issue=False):
        self.proc = subprocess.Popen(['node',str(ROOT/'sri-lab'/'receipts.mjs'),'issue' if issue else 'verify'],
                                    text=True,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
        self.key = self.call('pub') if issue else None

    def address(self, coin):
        return self.call('address',msg=coin['coin'][4:])


def epoch(t,info,public,slots):
    # Bootstrap pays the roster equally if a real block arrives in the first window.
    check(3 <= slots <= 96,'unsupported slot count')
    check(t['transactions']==[], 'demo requires an empty regtest mempool')
    check(t['default_witness_commitment']=='6a24aa21a9ed'+hash256(bytes(64)).hex(),'wrong BIP141 commitment')
    return digest(b'ark-sri/score/v1',bytes.fromhex(t['previousblockhash']),
                  pack('<IQII',t['height'],t['coinbasevalue'],FEE,slots),SHARE_TARGET.to_bytes(32),
                  *(bytes.fromhex(k) for k in (info['operator'],info['delegate'],public,*KEYS)))


def plan(contracts,t,info,tag,keys):
    members=split(keys,t['coinbasevalue']-FEE,len(keys))
    params=dict(mode='claims',operator=info['operator'],delegate=info['delegate'],members=members,round=tag)
    coin=contracts.call('contract',**params)
    check(coin['amount']==t['coinbasevalue'],'incorrect total')
    return dict(params=params,coin=coin)


def extra(tag,key,index):
    # The miner controls 16 bytes inside the hashed coinbase scriptSig.
    return digest(b'ark-sri/worker/v1',bytes.fromhex(tag),bytes.fromhex(key),pack('<I',index))[:32]


def identity(address,key):
    return 'sri/solo/'+address+'/'+key


def check_work(row,template,coin,address,tag,index,seq,winning=False,ignored=False):
    key,job,sol,channel=row['key'],row['job'],row['solution'],row['channel']
    check(key in KEYS and job['size']==16 and sol['extra2']==extra(tag,key,index),'wrong share owner or slot')
    check(channel['user_identity']==identity(address,key),'unexpected SRI identity')
    check(job['extra1']==channel['extranonce_prefix_hex'],'wrong SV2 channel prefix')
    check(int(channel['target_hex'],16)==MAX_TARGET and channel['share_batch_size']==1,'unexpected SRI target or batching')
    expected=seq-int(ignored)
    check(channel['shares_rejected']==0 and channel['shares_accepted']==expected and
          (channel['last_share_sequence_number'] or 0)==expected and channel['blocks_found']==int(winning),
          'missing upstream acceptance')
    check(row['response'].get('result') is True and not row['response'].get('error'),'SV1 submit failed')
    inspect(job,template,coin['coin'])
    work=reconstruct(job,sol)
    check(work==row['work'],'incorrect header or coinbase')
    value=int(work['hash'],16)
    check(value <= SHARE_TARGET and (value<=BLOCK_TARGET)==winning,'wrong work target')
    return work


def receipt(prev,row,index):
    channel=row['channel']
    return digest(b'ark-sri/receipt/v1',bytes.fromhex(prev),bytes.fromhex(row['key']),
                  pack('<IIII',index,channel['client_id'],channel['channel_id'],channel['last_share_sequence_number']),
                  bytes.fromhex(row['work']['header']))


def verify_scores(snapshot,contracts,signer,chain=None):
    if 'ledger' in snapshot:
        from sri_direct import verify_ledger
        return verify_ledger(snapshot,contracts,signer,chain)
    t,info,pub=snapshot['template'],snapshot['info'],snapshot['receiptKey']
    rows=snapshot['scoring']
    check(len(rows)==snapshot['slots'],'incomplete scoring window')
    seed=epoch(t,info,pub,len(rows))
    old=plan(contracts,t,info,seed,KEYS)
    address=signer.address(old['coin'])
    check(old==snapshot['bootstrap'],'incorrect opening job')
    prev=seed
    seen,counts,channels=set(),Counter(),{}
    for index,row in enumerate(rows):
        key=row['key']
        counts[key]+=1
        check_work(row,t,old['coin'],address,seed,index,counts[key])
        channel=row['channel']
        cid=(channel['client_id'],channel['channel_id'],channel['extranonce_prefix_hex'])
        check(channels.setdefault(key,cid)==cid,'changed scoring channel')
        work=row['work']['hash']
        check(work not in seen,'duplicate scoring share')
        seen.add(work)
        prev=receipt(prev,row,index)
        check(signer.call('check',publicKey=pub,msg=prev,signature=row['signature']),'invalid receipt chain')
    check(set(counts)==set(KEYS) and len(set(channels.values()))==len(KEYS),'missing or reused miner channel')
    check(prev==snapshot['seal'],'wrong receipt chain tip')
    tag=digest(b'ark-sri/pay/v1',bytes.fromhex(seed),bytes.fromhex(prev))
    return plan(contracts,t,info,tag,[r['key'] for r in rows])


def verify_winner(snapshot,record,contracts,signer,chain=None):
    expected=verify_scores(snapshot,contracts,signer,chain)
    check(expected['coin']==record['coin'] and expected['params']==record['params'],'incorrect payout vector')
    win=snapshot['winner']
    work=check_work(win,snapshot['template'],expected['coin'],signer.address(expected['coin']),
                    expected['params']['round'],0,1,True)
    check(work['hash']==record['blockhash'] and work['txid']==record['txid'],'unexpected winner')
    check(record['height']==snapshot['template']['height'],'wrong reward height')
    check(record['info']==snapshot['info'] and record['mode']=='claims','wrong operator')
    check(work['header']==snapshot['blockHeader'],'Core header does not match')
    return expected
