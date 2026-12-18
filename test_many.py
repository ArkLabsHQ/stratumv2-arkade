import json
import unittest
from dataclasses import replace

from pool import Contracts, MANY_WINDOW, Peer, ROOT, ZERO, display, hash256
from test_pool import T

KEYS = list(json.loads((ROOT/'miners.json').read_text()).values())
INFO = json.loads((ROOT/'evidence'/'many.json').read_text())['info']


class HundredMiners(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sdk = Contracts()
        cls.addClassCleanup(cls.sdk.close)

    def setUp(self):
        self.sdk.key = KEYS[27]
        self.peer = Peer(self.sdk, INFO['operator'], 'many', INFO['delegate'])
        # Exercise the window boundary directly. Full replay starts at share zero.
        self.peer.tip = bytes.fromhex('42' * 32)
        self.peer.chain[self.peer.tip] = (127, tuple(KEYS + KEYS[:27]))

    def test_share_weight_rounding_single_coin_and_no_recipient_signatures(self):
        p = self.peer.plan(T,self.sdk.key)
        self.assertEqual(len(p.coins),1)
        self.assertEqual(len(p.groups[0]),100)
        self.assertEqual(len(p.window),MANY_WINDOW)
        net = T['coinbasevalue']-2000
        self.assertEqual(sum(m['amount'] for m in p.groups[0]),net)
        for m in p.groups[0]:
            self.assertLess(abs(m['amount'] * MANY_WINDOW - net * p.window.count(m['key'])),MANY_WINDOW)
        share = self.peer.work(T,p.offer,(),b'roll')
        work = self.peer.accept(T,share)
        self.assertNotEqual(display(hash256(work.coinbase)),p.txid)
        self.assertEqual(self.peer.plan(T,KEYS[28]).window,p.window[1:]+(KEYS[28],))

    def test_reject_101_recipients_instead_of_silently_truncating(self):
        with self.assertRaisesRegex(ValueError,'too many recipients'):
            self.peer.plan(T,INFO['operator'])

    def test_delegate_and_last_payee_are_bound(self):
        p = self.peer.plan(T,self.sdk.key)
        with self.assertRaisesRegex(ValueError,'job differs'):
            self.peer.inspect(T,replace(p.offer,job=p.offer.job[:-1]+b'\x01'))
        self.peer.delegate = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
        altered = self.peer.plan(T,self.sdk.key)
        self.assertNotEqual(p.coins[0]['coin'],altered.coins[0]['coin'])
        with self.assertRaisesRegex(ValueError,'job differs'):
            self.peer.inspect(T,p.offer)
        args = dict(operator=INFO['operator'], mode='many', delegate=INFO['delegate'])
        changed = [dict(m) for m in p.groups[0]]
        changed[-1]['amount'] -= 1
        changed[0]['amount'] += 1
        other = self.sdk.call('contract',members=changed,**args)
        self.assertNotEqual(other['payoutHash'],p.coins[0]['payoutHash'])
        self.assertNotEqual(other['coin'],p.coins[0]['coin'])
        self.assertEqual(other['amount'],p.coins[0]['amount'])

    def test_many_bootstrap_is_guarded_with_one_payee(self):
        new = Peer(self.sdk, INFO['operator'], 'many', INFO['delegate'])
        p = new.plan(T,self.sdk.key)
        self.assertEqual(p.offer.parent,ZERO)
        self.assertEqual(len(p.coins[0]['outputs']),1)
        self.assertIn(INFO['delegate'],p.coins[0]['leaf'])
        new.accept(T,new.work(T,p.offer,()))
