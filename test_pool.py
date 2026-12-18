from dataclasses import replace
import unittest

import sv2
from pool import (BLOCK_TARGET, Contracts, Peer, SHARE_TARGET, ZERO, display, hash256,
                  reconstruct, split)

T = dict(height=106, transactions=[], bits='207fffff', coinbasevalue=5_000_000_000,
         curtime=1800000000, version=536870912, previousblockhash='11' * 32,
         default_witness_commitment='6a24aa21a9ed' + hash256(ZERO + ZERO).hex())


class MinerChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.a, cls.b, cls.op = [Contracts(n) for n in ('A', 'B', 'O')]
        for c in (cls.a, cls.b, cls.op):
            cls.addClassCleanup(c.close)

    def setUp(self):
        self.x, self.y = [Peer(k, self.op.key, 'pair') for k in (self.a, self.b)]
        self.first = self.x.plan(T, self.a.key).offer
        self.s = self.x.work(T, self.first, ())
        for peer in (self.x, self.y):
            peer.accept(T, self.s)
        self.p = self.y.plan(T, self.b.key)
        self.offer = self.p.offer

    def sign(self):
        return tuple(v.sign(T, self.offer) for v in (self.x, self.y))

    def test_equal_work_rounding_conserves_value(self):
        for sats in (9001, 9002, 9003, 9004):
            window = ('b', 'a', 'b', 'b')
            m = split(window, sats)
            self.assertEqual(sum(r['amount'] for r in m), sats)
            self.assertEqual(split(window[::-1], sats), m)
            self.assertLessEqual(abs(m[0]['amount'] - sats / 4), 0.5)
        self.assertEqual(split(('b', 'a'), 901)[0], dict(key='a', amount=451))

    def test_offline_payees_need_no_signatures_even_with_rolled_extranonce(self):
        guard = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
        for mode, delegate in [('delegated', None), ('guarded', guard)]:
            with self.subTest(mode=mode):
                a, b = [Peer(k, self.op.key, mode, delegate) for k in (self.a, self.b)]
                first = a.work(T, a.plan(T, self.a.key).offer, ())
                b.accept(T, first)
                plan = b.plan(T, self.b.key)
                self.assertEqual(len(plan.coins), 1)
                self.assertEqual(len(plan.coins[0]['outputs']), 2)
                with self.assertRaisesRegex(ValueError, 'no pre-signing'):
                    b.sign(T, plan.offer)
                share = b.work(T, plan.offer, (), b'roll')
                self.assertNotEqual(display(hash256(b.accept(T, share).coinbase)), plan.txid)

    def test_guarded_job_binds_the_independent_delegate_before_hashing(self):
        keys = ['79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
                'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5']
        with self.assertRaisesRegex(ValueError, 'delegate configuration'):
            Peer(self.a, self.op.key, 'guarded')
        good, changed = [Peer(self.a, self.op.key, 'guarded', k) for k in keys]
        first = good.work(T, good.plan(T, self.a.key).offer, ())
        for peer in (good, changed):
            peer.accept(T, first)
        job = changed.plan(T, self.b.key).offer
        with self.assertRaisesRegex(ValueError, 'job differs'):
            good.inspect(T, job)

    def test_cannot_rewrite_or_omit_previous_share_before_hashing(self):
        omit = self.y.plan(T, self.b.key, ZERO).offer
        with self.assertRaisesRegex(ValueError, 'best share tip'):
            self.y.work(T, omit, ())
        with self.assertRaisesRegex(ValueError, 'unknown share'):
            self.y.inspect(T, replace(omit, parent=bytes([7]) * 32), mining=False)
        with self.assertRaisesRegex(ValueError, 'credits someone else'):
            self.x.work(T, self.offer, ())

    def test_wrong_recipient_or_template_is_refused_before_signing(self):
        job = sv2.decode(self.offer.job)
        suffix = job.coinbase_tx_suffix.replace(bytes.fromhex(self.p.coins[0]['coin']),
                                               bytes.fromhex('5120' + self.op.key))
        self.assertNotEqual(job.coinbase_tx_suffix, suffix)
        bad = replace(job, coinbase_tx_suffix=suffix)
        for j in (bad, replace(job, merkle_path=(ZERO,)), replace(job, version=1)):
            with self.assertRaisesRegex(ValueError, 'differs'):
                self.x.sign(T, replace(self.offer, job=sv2.encode(j)))
        with self.assertRaisesRegex(ValueError, 'differs'):
            self.x.sign(dict(T, previousblockhash='22' * 32), self.offer)
        with self.assertRaisesRegex(ValueError, 'reward'):
            self.x.sign(dict(T, coinbasevalue=T['coinbasevalue'] - 1), self.offer)

    def test_no_mining_without_the_complete_signed_exit(self):
        a, b = self.sign()
        for sigs in [(), (a,), (b, a), (a, a)]:
            with self.assertRaisesRegex(ValueError, 'exit'):
                self.y.work(T, self.offer, sigs)
        with self.assertRaisesRegex(ValueError, 'wrong signer'):
            self.op.call('sign', **self.p.input(0))
        self.y.work(T, self.offer, (a, b))

    def test_even_block_level_work_cannot_credit_a_redirected_share(self):
        job = sv2.decode(self.first.job)
        coin = self.x.plan(T, self.a.key, ZERO).coins[0]
        diverted = job.coinbase_tx_suffix.replace(bytes.fromhex(coin['coin']),
                                                  bytes.fromhex('5120' + self.op.key))
        bad = replace(self.first, job=sv2.encode(replace(job, coinbase_tx_suffix=diverted)))
        for n in range(500):
            submit = sv2.encode(replace(sv2.decode(self.s.submit), nonce=n))
            if reconstruct(bad, submit).value <= BLOCK_TARGET:
                with self.assertRaisesRegex(ValueError, 'differs'):
                    self.x.accept(T, replace(self.s, offer=bad, submit=submit))
                return
        self.fail('missing block-level PoW fixture')

    def test_extranonce_changes_signed_outpoint(self):
        sigs = self.sign()
        s = self.y.work(T, self.offer, sigs)
        extra = bytes.fromhex('01000000')
        with self.assertRaisesRegex(ValueError, 'extranonce'):
            self.y.work(T, self.offer, sigs, extra)
        rolled = sv2.encode(replace(sv2.decode(s.submit), extranonce=extra))
        with self.assertRaisesRegex(ValueError, 'signed outpoint'):
            self.x.accept(T, replace(s, submit=rolled))
        new_id = display(hash256(reconstruct(s.offer, rolled).coinbase))
        with self.assertRaisesRegex(ValueError, 'bad exit signature'):
            self.a.call('verify', signatures=sigs, **dict(self.p.input(0), txid=new_id))

    def test_replay_relabelling_and_insufficient_work(self):
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            self.x.accept(T, self.s)
        with self.assertRaisesRegex(ValueError, 'differs'):
            self.x.accept(T, replace(self.s, offer=replace(self.first, miner=self.b.key)))
        msg = sv2.decode(self.s.submit)
        for n in range(500):
            bad = sv2.encode(replace(msg, nonce=n))
            if reconstruct(self.first, bad).value > SHARE_TARGET:
                with self.assertRaisesRegex(ValueError, 'insufficient PoW'):
                    self.x.accept(T, replace(self.s, submit=bad))
                break
        else:
            self.fail('missing invalid PoW fixture')

    def test_forks_converge_and_higher_work_wins(self):
        a, b = [Peer(k, self.op.key, 'solo') for k in (self.a, self.b)]
        sa = a.work(T, a.plan(T, self.a.key).offer, ())
        sb = b.work(T, b.plan(T, self.b.key).offer, ())
        da, db = a.accept(T, sa).digest, b.accept(T, sb).digest
        loser = a if da > db else b
        next_share = loser.work(T, loser.plan(T, loser.sdk.key).offer, (), b'roll')
        a.accept(T, sb)
        b.accept(T, sa)
        self.assertEqual(a.tip, min(da, db))
        self.assertEqual(a.tip, b.tip)
        for peer in a, b:
            peer.accept(T, next_share)
        self.assertEqual(a.tip, b.tip)
        self.assertEqual(a.chain[a.tip], (2, (loser.sdk.key, loser.sdk.key)))

    def test_solo_window_rolls_and_never_asks_another_miner_to_sign(self):
        peer = Peer(self.a, self.op.key, 'solo')
        other = Peer(self.b, self.op.key, 'solo')
        for i, miner in enumerate((other, peer, peer, peer, peer)):
            p = miner.plan(T, miner.sdk.key)
            s = miner.work(T, p.offer, (), i.to_bytes(4))
            peer.accept(T, s)
            other.accept(T, s)
        self.assertEqual(p.window, (self.a.key,) * 4)
        self.assertEqual(len(p.coins), 1)
        self.assertEqual(len(p.groups[0]), 1)
