"""One scoring epoch and one winning job, optionally with a deliberate SRI omission."""
import secrets
import time
from collections import Counter
from contextlib import ExitStack, closing
from copy import deepcopy

from pool import Contracts, SHARE_TARGET, check
from regtest import build_vm, save
from sri_miner import Miner, solve, inspect, reconstruct
from sri_round import (KEYS, NAMES, Receipts, epoch, plan, identity, extra, receipt, check_work,
                       verify_scores, verify_winner)
from sri_runtime import Reference, APP_REV


def wait_channel(sri,who,count):
    deadline=time.monotonic()+26
    rows=[]
    while time.monotonic()<deadline:
        rows=[r for r in sri.channels() if r['user_identity']==who]
        if len(rows)==1 and rows[0]['shares_accepted']>=count:
            return rows[0]
        if any(r['shares_rejected'] for r in rows):
            raise ValueError(f'pool rejected work: {rows}')
        time.sleep(.28)
    raise RuntimeError(f'pool failed to acknowledge {who} at {count}: {rows}')


def connect(sri,group,address,cleanup):
    miners=[]
    for i,key in enumerate(KEYS):
        ident=identity(address,key)
        label=f'{group}-{i}'
        port=sri.start_translator(label,ident)
        for _ in range(25):
            if 'listening on' in sri.logs(label):
                break
            time.sleep(.25)
        miner=cleanup.enter_context(Miner(port,f'ark.rig{i+1}'))
        miners.append(miner)
        print(group, NAMES[i], 'received job',miner.job['notify'][0],'on',port,flush=True)
    return miners


def submit(sri,m,i,t,p,address,index,seq,winning=False):
    key,tag,script=KEYS[i],p['params']['round'],p['coin']['coin']
    sol=solve(m.job,t,script,extra(tag,key,index),SHARE_TARGET,winning)
    work=reconstruct(m.job,sol)
    response=m.submit(sol)
    channel=wait_channel(sri,identity(address,key),seq)
    row=dict(key=key,job=m.job,solution=sol,response=response,work=work,channel=channel)
    check_work(row,t,p['coin'],address,tag,index,seq,winning)
    return row


def verify_refusals(snapshot,p,miner,verifier,signer):
    def refused(fn,needle):
        try:
            fn()
        except ValueError as exc:
            check(needle in str(exc),f'unexpected rejection: {exc}')
            return str(exc)
        raise ValueError('accepted incorrect payout job')
    short=deepcopy(snapshot)
    short['scoring'].pop()
    relabel=deepcopy(snapshot)
    relabel['scoring'][0]['key']=KEYS[1]
    stale=deepcopy(snapshot)
    direct='ledger' in snapshot
    if direct:
        stale['seal']='00'*32
    else:
        stale['scoring'][0]['signature']='00'*64
    fake=deepcopy(miner.job)
    script=p['coin']['coin']
    fake['notify'][3]=fake['notify'][3].replace(script,'5120'+KEYS[0])
    check(fake!=miner.job,'payout not found in job suffix')
    failures=dict(omission=refused(lambda:verify_scores(short,verifier,signer),'incomplete'),
                  reassign=refused(lambda:verify_scores(relabel,verifier,signer),'wrong share owner'),
                  diversion=refused(lambda:inspect(fake,snapshot['template'],script),'wrong payout'))
    reason='unrecognized ledger tip' if direct else 'invalid receipt'
    failures['tip' if direct else 'unsigned']=refused(lambda:verify_scores(stale,verifier,signer),reason)
    return failures


def run_round(lab,project,workloads,report,direct=False):
    sri=Reference(project,lab.folder)
    slots=sum(workloads)
    t=lab.rpc('getblocktemplate',{'rules':['segwit']})
    try:
        with closing(Contracts()) as builder,closing(Contracts()) as verifier,closing(Receipts(not direct)) as signer:
            salt=secrets.token_hex(32) if direct else signer.key
            seed=epoch(t,lab.info,salt,slots)
            initial=plan(builder,t,lab.info,seed,KEYS)
            address=signer.address(initial['coin'])
            snapshot=dict(revision=APP_REV,info=lab.info,slots=slots,template=t,
                          bootstrap=initial,scoring=[])
            if direct:
                build_vm()
                snapshot['salt']=salt
                sri.ignore=extra(seed,KEYS[2],3*(workloads[2]-1)+2)
            else:
                snapshot['receiptKey']=signer.key
            sri.start_pool(initial['coin']['coin'])
            report('mining','SRI pool connected to Bitcoin Core over IPC.',pool=f'127.0.0.1:{sri.port}',
                   reward=t['coinbasevalue'],tip=t['height']-1)
            with ExitStack() as cleanup:
                workers=connect(sri,'score',address,cleanup)
                report('mining','Three miners received the shared opening contract.',
                       translator=', '.join(f'127.0.0.1:{m.port}' for m in workers))
                if direct:
                    from sri_direct import direct_score
                    view=direct_score(lab,sri,workers,snapshot,initial,address,workloads,report)
                else:
                    prev=seed
                    counts=Counter()
                    schedule=[i for n in range(max(workloads)) for i,count in enumerate(workloads) if n<count]
                    for index,i in enumerate(schedule):
                        counts[i]+=1
                        row=submit(sri,workers[i],i,t,initial,address,index,counts[i])
                        prev=receipt(prev,row,index)
                        row['signature']=signer.call('sign',msg=prev)
                        snapshot['scoring'].append(row)
                        report('mining',f'Pool accepted share {index+1} of {slots} from {NAMES[i]}.',
                               credit=i)
                    snapshot['seal']=prev
            save(lab.folder/('ledger.json' if direct else 'receipts.json'),snapshot)
            sri.stop([f'score-{i}' for i in range(len(KEYS))])
            with closing(Receipts()) as public:
                p=verify_scores(snapshot,verifier,public)
                address=public.address(p['coin'])
                options={}
                if direct:
                    amount=next(m['amount'] for m in p['params']['members'] if m['key']==KEYS[2])
                    options['direct']={**view,'amount':amount}
                report('committed','Share window closed. Reopening channels for the payout contract.',
                       members=p['params']['members'],root=p['coin']['root'],**options)
                with ExitStack() as cleanup:
                    workers=connect(sri,'pay',address,cleanup)
                    for w in workers:
                        expected=verify_scores(snapshot,builder,public)
                        inspect(w.job,t,expected['coin']['coin'])
                    snapshot['refusals']=verify_refusals(snapshot,p,workers[0],verifier,public)
                    snapshot['jobs']=[w.job for w in workers]
                    report('committed','All three workers verified the exact payout. Four altered fixtures failed.',
                           passed='Ledger and payout checks' if direct else 'Receipt and payout checks',
                           translator=', '.join(f'127.0.0.1:{m.port}' for m in workers))
                    finder=0 if direct else 2
                    win=submit(sri,workers[finder],finder,t,p,address,0,1,True)
                    snapshot['winner']=win
                    work=win['work']
                    for _ in range(24):
                        if lab.rpc('getbestblockhash')==work['hash']:
                            break
                        time.sleep(.5)
                    check(lab.rpc('getbestblockhash')==work['hash'],'Core did not receive SRI solution')
                    snapshot['blockHeader']=lab.rpc('getblockheader',work['hash'],False)
                    block=lab.rpc('getblock',work['hash'],1)
                    check(block['tx'][0]==work['txid'] and block['height']==t['height'],'wrong coinbase')
                    output=lab.rpc('gettxout',work['txid'],0)
                    check(output and output['coinbase'] and output['scriptPubKey']['hex']==p['coin']['coin']
                          and output['value']*100_000_000==t['coinbasevalue'],'incorrect mined contract')
                    record=dict(mode='claims',info=lab.info,txid=work['txid'],height=t['height'],
                                blockhash=work['hash'],params=p['params'],coin=p['coin'])
                    verify_winner(snapshot,record,verifier,public)
                    save(lab.folder/'sri.json',snapshot)
                    save(lab.folder/'claims-winning.json',record)
                    report('maturing','SRI submitted the winning block. Core confirmed the shared coinbase.',
                           coinbase=record['txid'],height=record['height'],tip=record['height'],
                           passed='Winning header and coinbase')
                    return record
    finally:
        sri.stop()
