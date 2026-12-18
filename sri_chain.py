"""Capture the regtest header chain and block transaction IDs for local replay."""
import base64
import json
from urllib.request import Request, urlopen

from pool import check, BITS, BLOCK_TARGET, display, hash256
from regtest import save


def capture_chain(folder,port):
    def call(method,args):
        batch=[dict(jsonrpc='2.0',id=i,method=method,params=a) for i,a in enumerate(args)]
        auth=base64.b64encode(b'admin1:123').decode()  # isolated regtest fixture
        req=Request(f'http://127.0.0.1:{int(port)}/',json.dumps(batch).encode(),
                    {'Authorization':'Basic '+auth,'Content-Type':'application/json'})
        with urlopen(req,timeout=30) as reply:
            results={r['id']:r['result'] for r in json.load(reply)}
        return [results[i] for i in range(len(batch))]
    start=json.loads((folder/'claims.json').read_text())['height']
    end=call('getblockcount',[[]])[0]
    check(100<=end-start<=150,'unexpected regtest tip')
    ids=call('getblockhash',[[h] for h in range(start,end+1)])
    headers=call('getblockheader',[[h,False] for h in ids])
    blocks=call('getblock',[[h,1] for h in ids])
    save(folder/'chain.json',[dict(header=h,tx=b['tx']) for h,b in zip(headers,blocks)])
    raw=call('getblock',[[ids[0],0]])[0]
    (folder/'bitcoin-block.hex').write_text(raw+'\n',encoding='ascii')


def verify_chain(folder,snapshot,record):
    blocks=json.loads((folder/'chain.json').read_text())
    withdrawal=json.loads((folder/'claim-exit.json').read_text())
    raw=(folder/'bitcoin-block.hex').read_text(encoding='ascii').strip()
    check(blocks[0]['header']==snapshot['blockHeader'] and blocks[0]['tx']==[record['txid']],
          'wrong coinbase block')
    stripped=snapshot['winner']['work']['coinbase']
    coinbase=stripped[:8]+'0001'+stripped[8:-8]+'0120'+'00'*32+stripped[-8:]
    check(raw==snapshot['blockHeader']+'01'+coinbase and coinbase in record['prevTransactions'],
          'raw coinbase does not match the winning job and batch')
    prev=snapshot['template']['previousblockhash']
    heights={}
    for offset,b in enumerate(blocks):
        header=bytes.fromhex(b['header'])
        check(len(header)==80 and display(header[4:36])==prev,'disconnected block header')
        prev=display(hash256(header))
        check(int.from_bytes(header[72:76],'little')==BITS and int(prev,16)<=BLOCK_TARGET,
              'invalid regtest proof of work')
        txids=b['tx']
        check(txids and len(set(txids))==len(txids),'invalid block tx list')
        layer=[bytes.fromhex(t)[::-1] for t in txids]
        check(all(len(t)==32 for t in layer),'wrong transaction ID length')
        while len(layer)>1:
            if len(layer)%2:
                layer.append(layer[-1])
            layer=[hash256(layer[i]+layer[i+1]) for i in range(0,len(layer),2)]
        check(layer[0]==header[36:68],'incorrect block Merkle root')
        heights[prev]=offset
    def included(block_hash,txid):
        check(block_hash in heights and txid in blocks[heights[block_hash]]['tx'][1:],
              'missing transaction confirmation')
        return heights[block_hash]
    batch=included(record['confirmedIn'],record['batch']['commitment'])
    check(batch>=100,'premature coinbase spend')
    last=batch
    for leg in withdrawal['branch']:
        pos=included(leg['unrolledIn'],leg['treeTxid'])
        check(pos>last,'unexpected unroll order')
        last=pos
    final=included(withdrawal['confirmedIn'],withdrawal['payout']['txid'])
    check(final-last>=int(record['info']['unilateralExitDelay']),'premature withdrawal')
    check(final==len(blocks)-1,'unexpected chain tip')
    print(f"Verified the header chain from H={record['height']} to {record['height']+final}, "
          f"including boarding at H+{batch}.")
