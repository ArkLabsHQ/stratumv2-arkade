"""One command runs the isolated reference pool, browser dashboard and withdrawals."""
import argparse
import json
import shutil
import subprocess
import threading
import time
import webbrowser
from copy import deepcopy
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer

from claimdemo import exit_second
from offline import Lab
from pool import ROOT, FEE, check
from regtest import save
from sri_pool import run_round
from sri_chain import capture_chain
from stack import settings, stack
from sri_round import NAMES, KEYS
from sri_runtime import FILES, APP_REV, build, create_project


class Dashboard:
    def __init__(self):
        self.html=(FILES/'dashboard.html').read_text(encoding='utf8')
        self.state=dict(phase='starting',detail='Preparing the local Bitcoin and Arkade services.',
                        version=APP_REV[:8],pool='',translator='',height=None,tip=None,
                        reward=None,fee=FEE,root='',coinbase='',batch='',events=[],checks=[],
                        rows=[dict(name=n,key=k,shares=0,amount=None,claim='') for n,k in zip(NAMES,KEYS)])
        dashboard=self

        class Page(BaseHTTPRequestHandler):
            def log_message(self,*args):
                pass

            def do_GET(self):
                if self.path=='/':
                    raw,kind=dashboard.render(),'text/html'
                elif self.path=='/state.json':
                    raw,kind=json.dumps(dashboard.state),'application/json'
                else:
                    return self.send_error(404)
                data=raw.encode('utf8')
                self.send_response(200)
                self.send_header('Content-Type',kind+'; charset=utf-8')
                self.send_header('Cache-Control','no-store')
                self.send_header('Content-Length',str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server=ThreadingHTTPServer(('127.0.0.1',0),Page)
        self.url=f'http://127.0.0.1:{self.server.server_port}/'
        threading.Thread(target=self.server.serve_forever,daemon=True).start()

    def render(self):
        return self.html.replace('__STATE__',json.dumps(self.state).replace('<','\\u003c'))

    def update(self,phase,detail,*,members=None,credit=None,passed=None,claim=None,**data):
        s=deepcopy(self.state)
        s.update(phase=phase,detail=detail,**data)
        s['events'].append(detail)
        if credit is not None:
            s['rows'][credit]['shares']+=1
        if members:
            amounts={m['key']:m['amount'] for m in members}
            for row in s['rows']:
                row['amount']=amounts[row['key']]
        if claim:
            s['rows'][KEYS.index(claim[0])]['claim']=claim[1]
        if passed:
            s['checks'].append(dict(name=passed,**{'pass':True}))
        self.state=s
        print(phase,detail,flush=True)

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def settle(lab,record,report,direct=False):
    height=record['height']
    for depth in (25,50,75,99,100):
        lab.advance(height+depth)
        tip=int(lab.rpc('getblockcount'))
        report('maturing',f'{tip-height} blocks mined since the reward.',tip=tip)
    report('boarding','Coinbase mature. Boarding one contract VTXO.',passed='Coinbase maturity')
    lab.settle(record)
    batch_tip=int(lab.rpc('getblockcount'))
    report('claiming','The signed batch created one claim balance.',batch=record['batch']['commitment'],
           batchHeight=batch_tip,tip=batch_tip,passed='Signed batch and payout root')
    members=record['params']['members']
    first=min(range(len(members)),key=lambda i:members[i]['amount'])
    order=[first]+[i for i in range(len(members)) if i!=first]
    if direct:
        recovered=next(i for i,m in enumerate(members) if m['key']==KEYS[2])
        first=next(i for i in order if i!=recovered)
        order=[first,recovered]+[i for i in order if i not in (first,recovered)]
    result=subprocess.check_output(['node',str(ROOT/'authorize.mjs'),str(lab.folder/'claims.json'),str(first)])
    save(lab.folder/'tickets.json',json.loads(result))
    subprocess.run(['node',str(ROOT/'redeem.mjs'),str(lab.folder),lab.url,json.dumps(order)],check=True)
    redemptions=json.loads((lab.folder/'redemptions.json').read_text())
    for step in redemptions['steps']:
        m=record['params']['members'][step['index']]
        name=NAMES[KEYS.index(m['key'])]
        report('claiming',f"{name} received {m['amount']:,} sats in a miner-owned VTXO.",
               claim=(m['key'],step['txid']))
    report('claiming','Testing an independent Bitcoin withdrawal with the operator stopped.',
           passed='Replay and diversion refused')
    exit_second(lab)
    withdrawal=json.loads((lab.folder/'claim-exit.json').read_text())['payout']['txid']
    name=NAMES[KEYS.index(members[order[1]]['key'])]
    report('claiming',f'Bitcoin Core confirmed the withdrawal by {name}.',
           withdrawal=withdrawal,withdrawnBy=name,tip=int(lab.rpc('getblockcount')),passed='Independent withdrawal')


def run(args):
    page=Dashboard()
    print('Local dashboard',page.url,flush=True)
    if not args.no_browser:
        webbrowser.open(page.url)
    folder=lab=None
    try:
        if not (ROOT/'node_modules'/'@arkade-os'/'sdk').is_dir():
            page.update('starting','Installing the pinned Arkade SDK locally.')
            npm=shutil.which('npm.cmd') or shutil.which('npm')
            check(npm,'npm is required')
            subprocess.run([npm,'ci','--ignore-scripts','--no-fund','--no-audit'],cwd=ROOT,check=True)
        page.update('starting','Preparing Bitcoin Core and the pinned Stratum reference applications.')
        build(args.drop_share)
        folder=create_project(args.drop_share)
        page.update('starting','Starting the isolated Bitcoin Core and Arkade operator.')
        stack(folder,'start')
        lab=Lab(folder)
        page.update('starting','Funding the regtest operator and synchronizing the indexer.')
        lab.advance(300)
        record=run_round(lab,folder,args.work,page.update,args.drop_share)
        settle(lab,record,page.update,args.drop_share)
        capture_chain(lab.folder,settings(folder)['BITCOIN_RPC_PORT'])
        from sri_verify import verify
        verify(lab.folder)
        page.update('complete',f"All three miners claimed their payouts. {page.state['withdrawnBy']} also withdrew on Bitcoin regtest.",
                    passed='Independent transcript replay')
        save(lab.folder/'state.json',page.state)
        report=lab.folder/'report.html'
        report.write_text(page.render(),encoding='utf8')
        print('Saved report',report,flush=True)
        print('Verify with python sri_verify.py',lab.folder,flush=True)
    except Exception as exc:
        page.update('error',str(exc)[:280])
        raise
    finally:
        try:
            if folder:
                stack(folder,'stop')
        finally:
            time.sleep(2.2)
            page.close()


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--drop-share',action='store_true',help='make SRI ignore Rig 03 work and submit it directly to Arkade')
    parser.add_argument('--no-browser',action='store_true',help='print the dashboard link without opening it')
    parser.add_argument('--work',nargs=3,type=int,default=[3,2,1],metavar=('A','B','C'),
                        help='non-winning test shares to solve for each rig (1 to 32 each)')
    args=parser.parse_args()
    if not all(1<=n<=32 for n in args.work):
        parser.error('use 1 to 32 shares per rig')
    run(args)
