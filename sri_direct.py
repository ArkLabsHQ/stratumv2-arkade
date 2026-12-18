"""Censor one real scoring share at SRI. Recover it directly through Arkade."""
import json
import subprocess
import time
from collections import Counter
from hashlib import sha256
from struct import pack

from pool import ROOT, SHARE_TARGET, check, hash256
from regtest import VM, save
from sri_round import KEYS, NAMES, digest, epoch, extra, identity, plan, check_work
from sri_miner import inspect, reconstruct, solve


def ledger(action,spec,**data):
    req=dict(action=action,spec=spec,**data)
    result=subprocess.check_output(['node',str(ROOT/'share-ledger.mjs')],input=json.dumps(req),text=True,timeout=60)
    return json.loads(result.strip().splitlines()[-1])


def manifest(jobs,seed,info,limit):
    tickets=[]
    layer=[]
    for slot in range(96):
        i=slot%3
        job,key=jobs[i],KEYS[i]
        sol=dict(extra2=extra(seed,key,slot),ntime=job['notify'][7],nonce='00000000')
        prefix=bytes.fromhex(reconstruct(job,sol)['header'])[:76]
        layer.append(sha256(b'\x01'+pack('<I',slot)+bytes.fromhex(key)+prefix).digest())
        tickets.append(dict(slot=slot,miner=key,prefix=prefix.hex(),proof=''))
    check(len({t['prefix'] for t in tickets})==96,'reused worker prefix')
    layer.extend([bytes(32)]*32)
    for level in range(7):
        for slot,ticket in enumerate(tickets):
            ticket['proof']+=layer[(slot>>level)^1].hex()
        layer=[sha256(b'\x02'+left+right).digest() for left,right in zip(layer[::2],layer[1::2])]
    spec=dict(operator=info['operator'],rescue=info['delegate'],jobsRoot=layer[0].hex(),limit=limit)
    return spec,tickets


def fund(lab,spec):
    meta=ledger('describe',spec)
    check(meta['address'].startswith('tark1'),'expected an offchain regtest address')
    cmd=['docker','exec',lab.project+'-arkd','ark','send','--to',meta['address'],
         '--amount','20000','--password','secret']
    result=json.loads(subprocess.check_output(cmd,text=True,timeout=45))
    funding=ledger('funding',spec,url=lab.url,txid=result['txid'])
    print('Offchain ledger funding',funding['txid'],flush=True)
    return dict(spec=spec,meta=meta,funding=funding,steps=[])


def nonce_for(ticket,valid):
    prefix=bytes.fromhex(ticket['prefix'])
    for n in range(100000):
        nonce=pack('<I',n)
        high=hash256(prefix+nonce)[-1]
        if (valid and 128<=high<192) or (not valid and high>=192):
            return nonce.hex()
    raise ValueError('no test nonce')


def bitcoin_state(lab):
    return dict(tip=lab.rpc('getbestblockhash'),mempool=lab.rpc('getrawmempool',False,True))


def direct_score(lab,sri,workers,snapshot,initial,address,workloads,report):
    from sri_pool import submit, wait_channel
    seed=initial['params']['round']
    t=snapshot['template']
    jobs=[m.job for m in workers]
    for j in jobs:
        inspect(j,t,initial['coin']['coin'])
    spec,tickets=manifest(jobs,seed,lab.info,snapshot['slots'])
    before=bitcoin_state(lab)
    book=fund(lab,spec)
    snapshot.update(ledger=book,openingJobs=jobs,before=before)
    save(lab.folder/'opening.json',snapshot)
    schedule=[3*n+i for n in range(max(workloads)) for i,count in enumerate(workloads) if n<count]
    dropped=3*(workloads[2]-1)+2
    schedule.remove(dropped)
    schedule.append(dropped)
    view=dict(miner=NAMES[2],slot=dropped,poolShares=0,credits=0,submitted=0,recovered=False)
    report('mining','Opened an offchain share ledger with 32 candidate jobs per rig.',direct=view)
    cursor=book['funding']
    for slot in schedule:
        i=slot%3
        seq=slot//3+1
        if slot==dropped:
            worker=workers[i]
            key=KEYS[i]
            who=identity(address,key)
            prior=wait_channel(sri,who,seq-1)
            solution=solve(worker.job,t,initial['coin']['coin'],extra(seed,key,slot),SHARE_TARGET,False)
            work=reconstruct(worker.job,solution)
            response=worker.submit(solution)
            for _ in range(30):
                logs=sri.logs('pool')
                if any('SRI_LAB_IGNORED' in line and solution['extra2'] in line for line in logs.splitlines()):
                    break
                time.sleep(.25)
            else:
                raise RuntimeError('pool did not record the intentional drop')
            time.sleep(1.3)
            after=wait_channel(sri,who,seq-1)
            row=dict(key=key,job=worker.job,solution=solution,response=response,work=work,channel=after,
                     ignored=True,before=prior)
            check_work(row,t,initial['coin'],address,seed,slot,seq,ignored=True)
            view={**view,'submitted':len(schedule),'shareHash':work['hash']}
            report('mining','SRI deliberately ignored Rig 03’s valid submission. No upstream acknowledgment.',
                   direct=view,passed='Intentional pool omission')
        else:
            row=submit(sri,workers[i],i,t,initial,address,slot,seq)
        row['slot']=slot
        snapshot['scoring'].append(row)
        ticket=dict(tickets[slot],nonce=row['work']['header'][152:])
        check(row['work']['header']==ticket['prefix']+ticket['nonce'],'header differs from approved job')
        params={}
        if slot==dropped:
            first=snapshot['scoring'][0]
            replay=dict(tickets[first['slot']],nonce=first['work']['header'][152:])
            params['test']=dict(invalidNonce=nonce_for(ticket,False),otherKey=KEYS[0],replay=replay)
            save(lab.folder/'ignored.json',row)
        if slot==dropped:
            pool_id=sri.containers['pool']
            subprocess.check_call(['docker','pause',pool_id],stdout=subprocess.DEVNULL)
        try:
            if slot==dropped:
                status=subprocess.check_output(['docker','inspect','--format','{{.State.Paused}}',pool_id],text=True)
                check(status.strip()=='true','pool was not suspended')
                report('mining','SRI pool paused. Rig 03 is submitting directly to Arkade.')
            step=ledger('credit',spec,url=lab.url,txid=cursor['txid'],vout=cursor.get('vout',0),
                        ticket=ticket,**params)
        finally:
            if slot==dropped:
                subprocess.check_call(['docker','unpause',pool_id],stdout=subprocess.DEVNULL)
        book['steps'].append(step)
        cursor=step
        count=len(book['steps'])
        view={**view,'poolShares':count-int(slot==dropped),'submitted':count,'credits':count}
        if slot!=dropped:
            report('mining',f'Pool accepted {NAMES[i]} share. Arkade recorded credit {count}.',
                   credit=i,direct=view)
        else:
            view.update(recovered=True,ledgerTx=step['txid'])
            report('mining','Rig 03 submitted the omitted work directly. Arkade credited it without a pool signature.',
                   credit=i,direct=view,passed='Direct Arkade credit')
    unused=next((x for x in tickets if x['slot'] not in schedule),None)
    if unused:
        book['closed']=ledger('credit',spec,url=lab.url,txid=cursor['txid'],vout=0,
                              ticket=dict(unused,nonce=nonce_for(unused,True)),closed=True)
    snapshot.update(after=bitcoin_state(lab),seal=cursor['txid'])
    check(before==snapshot['after'] and before['tip']==t['previousblockhash'] and not before['mempool']['txids'],
          'Bitcoin tip or mempool changed during accounting')
    view={**view,'extraBitcoinTxs':0}
    report('mining','Accounting complete. Bitcoin tip and mempool sequence stayed unchanged.',
           direct=view,passed='No Bitcoin accounting transactions')
    return view


def verify_ledger(s,contracts,public,chain=None):
    t,info,limit,rows=s['template'],s['info'],s['slots'],s['scoring']
    check('receiptKey' not in s and all('signature' not in r for r in rows),'unexpected receipt')
    check(len(rows)==limit,'incomplete scoring window')
    seed=epoch(t,info,s['salt'],limit)
    opening=plan(contracts,t,info,seed,KEYS)
    check(opening==s['bootstrap'],'incorrect opening job')
    address=public.address(opening['coin'])
    jobs=s['openingJobs']
    check(len(jobs)==len(KEYS) and len({j['extra1'] for j in jobs})==len(KEYS),'bad channels')
    for j in jobs:
        inspect(j,t,opening['coin']['coin'])
    spec,tickets=manifest(jobs,seed,info,limit)
    book=s['ledger']
    check(book['spec']==spec,'invalid job commitment')
    check(len(book['steps'])==limit,'missing ledger transition')
    check(s['before']==s['after'] and s['before']['tip']==t['previousblockhash']
          and s['before']['mempool']['txids']==[] and 'mempool_sequence' in s['before']['mempool'],
          'unexpected Bitcoin activity during accounting')
    seen=set()
    counts=Counter()
    for pos,(row,step) in enumerate(zip(rows,book['steps'])):
        slot=row['slot']
        check(0<=slot<96 and slot==step['slot'] and slot not in seen,'duplicate or mismatched slot')
        seen.add(slot)
        i=slot%3
        check(row['key']==KEYS[i] and row['job']==jobs[i],'wrong share owner or slot')
        counts[i]+=1
        seq=counts[i]
        ignored=pos==limit-1
        check(seq==slot//3+1 and bool(row.get('ignored'))==ignored,'bad slot sequence')
        work=check_work(row,t,opening['coin'],address,seed,slot,seq,ignored=ignored)
        check(work['header'][:152]==tickets[slot]['prefix'],'unexpected header')
        if ignored:
            check(i==2 and all(row['channel'][k]==row['before'][k] for k in (
                'client_id','channel_id','user_identity','shares_accepted','shares_rejected',
                'last_share_sequence_number','blocks_found')),'pool acknowledged the omitted share')
            check({f['name'] for f in step['refused']}=={'invalid proof of work','changed beneficiary',
                  'replayed credit','removed prior credit'},'missing refusal')
    check(set(counts)=={0,1,2},'missing miner')
    if limit<96:
        check(book['closed'][0]['name']=='credit after closure','window did not close')
    check(s['seal']==book['steps'][-1]['txid'],'unrecognized ledger tip')
    audited=ledger('audit',**{k:book[k] for k in ('spec','meta','funding','steps')})
    requests=audited['requests']
    for req,row in zip(requests,rows):
        req.update(header=row['work']['header'],miner=row['key'],slot=row['slot'])
    encoded=''.join(json.dumps(r)+'\n' for r in requests)
    output=subprocess.check_output([VM,'ledger'],input=encoded,text=True)
    entries=[json.loads(line) for line in output.splitlines()]
    check(len(entries)==limit,'incomplete VM replay')
    for step,entry in zip(book['steps'],entries):
        check(entry['accepted'] and entry['signaturesVerified'] and entry['txid']==step['txid'],
              f'ledger verification failed {entry}')
    if chain is not None:
        virtual={book['funding']['txid']}
        for entry in entries:
            virtual.update([entry['txid'],entry['checkpointTxid']])
        check(virtual.isdisjoint(txid for block in chain for txid in block['tx']),
              'accounting transaction appeared in a Bitcoin block')
    state=bytes.fromhex(audited['state'])
    check(audited['txid']==s['seal'] and state==bytes(int(i in seen) for i in range(128))+pack('<I',limit),
          'wrong ledger state')
    funding=book['funding']
    tag=digest(b'stratarkade/v2/ledger',bytes.fromhex(seed),bytes.fromhex(funding['txid']),
               pack('<I',funding['vout']),bytes.fromhex(s['seal']),state)
    return plan(contracts,t,info,tag,[tickets[i]['miner'] for i,b in enumerate(state[:96]) if b])
