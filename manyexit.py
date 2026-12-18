"""Recover two miners from a shared leaf or distinct branches with arkd offline."""

from contextlib import closing
from struct import pack

from pool import Contracts, check, output
from regtest import save


def _branch(lab, saved, commitment, leaf, decoded):
    path = []
    txid = leaf
    while txid != commitment:
        check(txid in saved and txid not in path, 'disconnected VTXO branch')
        if txid not in decoded:
            tx = lab.rpc('decoderawtransaction', saved[txid])
            check(tx['txid'] == txid and len(tx['vin']) == 1, 'wrong tree transaction')
            decoded[txid] = tx
        path.append(txid)
        txid = decoded[txid]['vin'][0]['txid']
    check(path, 'missing virtual transaction')
    return path[::-1]


def _publish(lab, tx, raw):
    txid = tx['txid']
    anchor = tx['vout'][-1]
    check(anchor['scriptPubKey']['hex'] == '51024e73' and anchor['value'] == 0,
          'expected a zero-value P2A output')
    sponsor, = lab.rpc('listunspent', 1, 9999999, [], True, {'maximumCount': 1})
    change = int(sponsor['amount'] * 100_000_000) - 15_000
    check(change > 1000, 'insufficient regtest fee reserve')
    child = pack('<IB', 3, 2)
    for parent, vout in ((txid, anchor['n']), (sponsor['txid'], sponsor['vout'])):
        child += bytes.fromhex(parent)[::-1] + pack('<IBI', vout, 0, 0xfffffffd)
    child += b'\x01' + output(change, bytes.fromhex(sponsor['scriptPubKey'])) + bytes(4)
    signed = lab.rpc('signrawtransactionwithwallet', child.hex(),
                     [dict(txid=txid, vout=anchor['n'], scriptPubKey='51024e73', amount=0)])
    package = lab.rpc('submitpackage', [raw, signed['hex']])
    check(package['package_msg'] == 'success', package)
    block = lab.rpc('-generate', 1)['blocks'][0]
    included = set(lab.rpc('getblock', block, 1)['tx'])
    package_ids = {entry['txid'] for entry in package['tx-results'].values()}
    check(len(package_ids) == 2 and txid in package_ids and package_ids <= included,
          'unroll package did not confirm')
    return dict(treeTxid=txid, raw=raw, sponsor=signed['hex'], package=package['package_msg'],
                unrolledIn=block)


def recover(lab, record, labels):
    batch = record['batch']
    saved = {node['txid']: node['raw'] for node in batch['saved']}
    check(len(saved) == len(batch['saved']), 'duplicate saved transaction')
    vtxos = record['vtxos']
    check(len(labels) == len(vtxos) >= 2, 'expected one fixture label per miner')
    last = next((i for i in reversed(range(len(vtxos)))
                 if vtxos[i]['txid'] != vtxos[0]['txid']), len(vtxos) - 1)
    decoded, published, payouts = {}, {}, []
    for i in (0, last):
        coin = vtxos[i]
        path = _branch(lab, saved, batch['commitment'], coin['txid'], decoded)
        for txid in path:
            if txid not in published:
                published[txid] = _publish(lab, decoded[txid], saved[txid])
        utxo = lab.rpc('gettxout', coin['txid'], coin['vout'])
        check(utxo and utxo['confirmations'] == 1 and utxo['scriptPubKey']['hex'] == coin['script']
              and utxo['value'] * 100_000_000 == coin['value'], 'wrong unrolled coin')
        with closing(Contracts(labels[i])) as owner:
            payout = owner.call('recover', operator=record['info']['operator'], **coin)
        early = lab.rpc('testmempoolaccept', [payout['raw']])[0].get('reject-reason')
        check(early == 'non-BIP68-final', 'early spend should fail its relative lock')
        payouts.append(dict(index=i, key=owner.key, path=path, earlyReject=early, **payout))
        print('Unrolled miner', i, 'via', len(path), 'virtual transactions', flush=True)

    lab.rpc('-generate', 4)
    for payout in payouts:
        check(lab.rpc('sendrawtransaction', payout['raw']) == payout['txid'], 'unexpected exit')
    block = lab.rpc('-generate', 1)['blocks'][0]
    for payout in payouts:
        coin = lab.rpc('gettxout', payout['txid'], 0)
        check(coin and coin['confirmations'] == 1 and coin['scriptPubKey']['hex'] == payout['script']
              and coin['value'] * 100_000_000 == payout['amount'], 'unconfirmed withdrawal')
    result = dict(mode=record['mode'], steps=list(published.values()), payouts=payouts,
                  confirmedIn=block)
    save(lab.folder / (record['mode'] + '-recovery.json'), result)
    print('Operator down, withdrawals confirmed for miners', 0, last, block, flush=True)
    return result
