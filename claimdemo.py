"""One boarded contract VTXO and miner-authorized, single-use withdrawals."""
import json
import subprocess
import sys
from contextlib import closing
from pathlib import Path

from many import LABELS, mine
from manyexit import _publish
from offline import Lab
from pool import Contracts, ROOT, check
from regtest import build_vm, save
from replay import audit_claims
from stack import create, stack


def exit_second(lab):
    build_vm()
    audit = audit_claims(lab.folder)
    record = json.loads((lab.folder/'claims.json').read_text())
    member = record['params']['members'][audit['selected']]
    labels = {**LABELS, **{k:l for l,k in json.loads((ROOT/'more-miners.json').read_text()).items()}}
    lab.disconnect()
    branch = []
    for ancestor in audit['branch']:
        tx = lab.rpc('decoderawtransaction',ancestor['raw'])
        check(tx['txid']==ancestor['txid'],'unexpected ancestor')
        branch.append(_publish(lab,tx,ancestor['raw']))
        print('Published',len(branch),tx['txid'],tx['vsize'],'vB',flush=True)
    leaf = branch[-1]['treeTxid']
    status = lab.rpc('gettxout',leaf,0)
    check(status['value']*100_000_000==member['amount'] and status['confirmations']==1,'wrong payment')
    with closing(Contracts(labels[member['key']])) as miner:
        payout = miner.call('recover',operator=record['params']['operator'],txid=leaf,vout=0,
                            value=member['amount'],script=status['scriptPubKey']['hex'])
    test = lab.rpc('testmempoolaccept',[payout['raw']])[0]
    check(test.get('reject-reason')=='non-BIP68-final','expected immature miner exit')
    lab.rpc('-generate',4)
    check(lab.rpc('sendrawtransaction',payout['raw'])==payout['txid'],'wrong withdrawal')
    block = lab.rpc('-generate',1)['blocks'][0]
    final = lab.rpc('gettxout',payout['txid'],0)
    check(final['confirmations']==1 and final['value']*100_000_000==member['amount']-1000
          and final['scriptPubKey']['hex']==payout['script'],'withdrawal unavailable')
    save(lab.folder/'claim-exit.json',dict(branch=branch,payout=payout,early=test['reject-reason'],
                                           confirmedIn=block))
    print('Second claimant withdrew with the operator offline',payout['txid'],flush=True)


def run(folder, count=128):
    lab = Lab(folder)
    lab.advance(300)
    keys = list(LABELS) + list(json.loads((ROOT/'more-miners.json').read_text()).values())
    if not 3 <= count <= len(keys):
        raise ValueError('demo needs between 3 and 128 fixture signers')
    record = mine(lab,folder,'claims',keys[:count],count + max(1,count//4))
    save(lab.folder/'claims-winning.json',record)
    lab.settle(record)
    result = subprocess.check_output(['node',str(ROOT/'authorize.mjs'),str(lab.folder/'claims.json')])
    save(lab.folder/'tickets.json',json.loads(result))
    order = [1,0,*range(count-1,1,-1)]
    subprocess.run(['node',str(ROOT/'redeem.mjs'),str(lab.folder),lab.url,json.dumps(order)],check=True)
    exit_second(lab)
    return lab


if __name__ == '__main__':
    if len(sys.argv)>1:
        run(Path(sys.argv[1]).resolve())
    else:
        p = create()
        try:
            stack(p,'start')
            run(p)
        finally:
            stack(p,'stop')
