"""Replay a captured Stratum / Arkade lab run without the operator or Docker."""
import json
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

from pool import Contracts, ROOT, FEE, check
from regtest import build_vm
from replay import audit_claims
from sri_chain import verify_chain
from sri_miner import inspect
from sri_pool import verify_refusals
from sri_round import KEYS, Receipts, verify_winner
from sri_runtime import APP_REV


def corroborate(folder,snapshot):
    def log(label):
        return (folder/(label+'.log')).read_text(encoding='utf8')
    pool=log('pool')
    check('Bitcoin Core v31 detected over IPC' in pool,'missing IPC connection')
    check('Propagating solution to the Template Provider.' in pool and
          'Block Found!!! 💰'+snapshot['winner']['work']['hash'] in pool,'missing SRI solution')
    for group in ('score','pay'):
        for i in range(len(KEYS)):
            check('SetupConnectionSuccess(used_version: 2' in log(f'{group}-{i}'),'missing SV2 handshake')
    for row in [*snapshot['scoring'],snapshot['winner']]:
        group='pay' if row is snapshot['winner'] else 'score'
        ch,sol=row['channel'],row['solution']
        ignored=row.get('ignored',False)
        cid,seq=ch['channel_id'],(ch['last_share_sequence_number'] or 0)+int(ignored)
        ack=f'SubmitSharesSuccess(channel_id={cid}, last_sequence_number={seq}, new_submits_accepted_count=1'
        check((ack in log(f'{group}-{KEYS.index(row["key"])}'))!=ignored,'unexpected SV2 acknowledgment status')
        submit=f'SubmitSharesExtended(channel_id={cid}, sequence_number={seq}, '
        body=(f'nonce=0x{sol["nonce"]}, ntime={int(sol["ntime"],16)}, version=0x{row["job"]["notify"][5]}, '
              f'extranonce=B032({sol["extra2"]})')
        check(any(submit in line and body.lower() in line.lower() for line in pool.splitlines()),
              'pool log missing matching submission')
        if ignored:
            marker=f"SRI_LAB_IGNORED client_id={ch['client_id']} {submit}"
            check(any(marker in line and body.lower() in line.lower() for line in pool.splitlines()),
                  'missing deliberate drop')
    check(pool.count('SRI_LAB_IGNORED')==int('ledger' in snapshot),'unexpected number of drops')


def verify(folder):
    folder=Path(folder).resolve()
    check((folder/'claim-exit.json').is_file(),'missing exit evidence')
    snapshot=json.loads((folder/'sri.json').read_text())
    record=json.loads((folder/'claims.json').read_text())
    direct='ledger' in snapshot
    receipts=json.loads((folder/('ledger.json' if direct else 'receipts.json')).read_text())
    check(snapshot['revision']==APP_REV,'unexpected SRI revision')
    check(record['batch']['minimum']==FEE,'unexpected boarding fee')
    failures=record['batch']['rejected']
    check(len(failures)==2 and all('INVALID_INTENT_PROOF' in x for x in failures),
          'missing boarding rejection evidence')
    refused=json.loads((folder/'redemptions.json').read_text())['refused']
    scenarios={'redirect payment','retain old root','redirect remaining balance','change amount',
               'signed second vault','signed excess claim','replay on successor','stale proof, valid authorization'}
    check({x['name'] for x in refused}==scenarios and all('INVALID_ARK_PSBT' in x['reason'] for x in refused),
          'missing claim rejection evidence')
    check(receipts=={k:v for k,v in snapshot.items() if k not in ('winner','jobs','refusals','blockHeader')},
          'inconsistent scoring snapshot')
    build_vm()
    if direct:
        opening=json.loads((folder/'opening.json').read_text())
        check(opening==dict({k:v for k,v in receipts.items() if k not in ('after','seal')},scoring=[],
              ledger=dict({k:v for k,v in receipts['ledger'].items() if k!='closed'},steps=[])),
              'ledger funding or opening jobs changed')
        check(json.loads((folder/'ignored.json').read_text())==snapshot['scoring'][-1],'wrong omitted share')
        recovered=next(i for i,m in enumerate(record['params']['members']) if m['key']==KEYS[2])
        payouts=json.loads((folder/'redemptions.json').read_text())
        check(payouts['order'][1]==recovered,'independent withdrawal must be by the ignored miner')
        value=record['params']['members'][recovered]['amount']
    with closing(Contracts()) as sdk, closing(Receipts()) as signer:
        p=verify_winner(snapshot,record,sdk,signer,json.loads((folder/'chain.json').read_text()))
        jobs=snapshot['jobs']
        check(len(jobs)==len(KEYS) and snapshot['winner']['job']==jobs[0 if direct else 2],'wrong winning job')
        for job in jobs:
            inspect(job,snapshot['template'],p['coin']['coin'])
        refusals=verify_refusals(snapshot,p,SimpleNamespace(job=jobs[0]),sdk,signer)
        check(refusals==snapshot['refusals'],'rejection tests disagree')
    corroborate(folder,snapshot)
    verify_chain(folder,snapshot,record)
    print(f"Verified {len(snapshot['scoring'])} scoring shares and one winning job from {len(jobs)} rigs.")
    subprocess.run(['node',str(ROOT/'audit.mjs')],input=json.dumps(dict(record=record)),text=True,check=True)
    audit_claims(folder)
    if direct:
        print(f'Rig 03 recovered a dropped share, received {value:,} sats and withdrew {value-1000:,} sats.')
        print('Each ledger update and checkpoint has exactly one Arkade operator signature. No Bitcoin accounting transactions.')
    print('Verified the boarding spend, claims and independent withdrawal.')


if __name__=='__main__':
    verify(Path(sys.argv[1]) if len(sys.argv)>1 else ROOT/'evidence'/'sri')
