"""Run against the signed three-worker fixture, without any Docker services."""
import json
import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from pool import Contracts, ROOT
from sri_chain import verify_chain
from sri_miner import inspect, reconstruct
from sri_round import KEYS, Receipts, verify_winner
from sri_verify import corroborate

DIR=ROOT/'evidence'/'sri'


def read(name):
    return json.loads((DIR/name).read_text())


class TestReferencePool(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sdk=Contracts()
        cls.addClassCleanup(cls.sdk.close)
        cls.signer=Receipts()
        cls.addClassCleanup(cls.signer.close)

    def setUp(self):
        self.snap=read('sri.json')
        self.record=read('claims.json')

    def validate(self):
        return verify_winner(self.snap,self.record,self.sdk,self.signer)

    def test_receipts_and_winning_header(self):
        expected=self.validate()
        by_key={m['key']:m['amount'] for m in expected['params']['members']}
        self.assertEqual([by_key[k] for k in KEYS],[624999000,416666000,208333000])
        win=self.snap['winner']
        self.assertEqual(win['work'],reconstruct(win['job'],win['solution']))
        corroborate(DIR,self.snap)
        verify_chain(DIR,self.snap,self.record)

    def test_sv1_acceptance_alone_is_insufficient(self):
        row=self.snap['scoring'][0]
        self.assertIs(row['response']['result'],True)
        row['channel']['shares_accepted']=0
        with self.assertRaisesRegex(ValueError,'upstream acceptance'):
            self.validate()

    def test_seal_and_receipt(self):
        original=self.snap['seal']
        self.snap['seal']='00'*32
        with self.assertRaisesRegex(ValueError,'receipt chain tip'):
            self.validate()
        self.snap['seal']=original
        self.snap['scoring'][1]['signature']='00'*64
        with self.assertRaisesRegex(ValueError,'invalid receipt'):
            self.validate()

    def test_drop_reassign_duplicate(self):
        for case in ('drop','reassign','repeat'):
            self.snap=read('sri.json')
            rows=self.snap['scoring']
            if case=='drop':
                rows.pop()
            elif case=='reassign':
                rows[0]['key']=KEYS[1]
            else:
                rows[2]=deepcopy(rows[0])
            with self.subTest(case=case),self.assertRaises(ValueError):
                self.validate()

    def test_tampered_payout(self):
        self.record['params']['members'][0]['amount']+=1
        self.record['params']['members'][1]['amount']-=1
        with self.assertRaisesRegex(ValueError,'payout vector'):
            self.validate()

    def test_tampered_winner(self):
        sol=self.snap['winner']['solution']
        sol['nonce']=f"{int(sol['nonce'],16)^1:08x}"
        with self.assertRaisesRegex(ValueError,'incorrect header'):
            self.validate()

    def test_wrong_job(self):
        script=self.record['coin']['coin']
        for field in ('tip','reward','address','bits','witness','size'):
            job=deepcopy(self.snap['jobs'][0])
            p=job['notify']
            if field=='tip':
                p[1]='00'*32
            elif field=='reward':
                reward=self.snap['template']['coinbasevalue']
                p[3]=p[3].replace(reward.to_bytes(8,'little').hex(),(reward-1).to_bytes(8,'little').hex())
            elif field=='address':
                p[3]=p[3].replace(script,'5120'+KEYS[2])
            elif field=='bits':
                p[6]='1d00ffff'
            elif field=='witness':
                p[3]=p[3].replace('aa21a9ed','aa21a9ef')
            else:
                job['size']+=1
            with self.subTest(field=field),self.assertRaises(ValueError):
                inspect(job,self.snap['template'],script)

    def test_header_gap_and_fake_batch(self):
        with TemporaryDirectory() as name:
            path=Path(name)
            for filename in ['claim-exit.json','bitcoin-block.hex']:
                (path/filename).write_bytes((DIR/filename).read_bytes())
            blocks=read('chain.json')
            blocks.pop(50)
            (path/'chain.json').write_text(json.dumps(blocks))
            with self.assertRaisesRegex(ValueError,'disconnected block'):
                verify_chain(path,self.snap,self.record)
        self.record['confirmedIn']=self.record['blockhash']
        with self.assertRaisesRegex(ValueError,'missing transaction confirmation'):
            verify_chain(DIR,self.snap,self.record)
