import unittest
from dataclasses import replace
from hashlib import sha256

from sv2 import (NewExtendedMiningJob, SetNewPrevHash, SubmitSharesExtended,
                 decode, encode, reconstruct)


JOB = NewExtendedMiningJob(1, 2, None, 0x20000000, False, (),
                           bytes.fromhex("0100000001"), b"\xab")
PREV = SetNewPrevHash(1, 2, bytes(range(32)), 12, 0x207FFFFF)
SHARE = SubmitSharesExtended(1, 3, 2, 4, 12, 0x20000000, b"\x05\x06")


class Frames(unittest.TestCase):
    def test_wire_layout(self):
        examples = [
            (JOB, "00801f190000 01000000 02000000 00 00000020 00 00 0500 0100000001 0100 ab"),
            (PREV, "008020300000 01000000 02000000 000102030405060708090a0b0c0d0e0f"
                   "101112131415161718191a1b1c1d1e1f 0c000000 ffff7f20"),
            (SHARE, "00801b1b0000 01000000 03000000 02000000 04000000 0c000000 00000020 02 0506"),
        ]
        for msg, raw in examples:
            frame = bytes.fromhex(raw)
            self.assertEqual(encode(msg), frame)
            self.assertEqual(decode(frame), msg)

    def test_maximum_lengths_and_bool_padding(self):
        job = replace(JOB, merkle_path=(bytes(32),) * 255, coinbase_tx_suffix=bytes(65535))
        frame = bytearray(encode(job))
        frame[19] = 0xFE
        self.assertEqual(decode(frame), job)
        frame[19] = 0xFF
        self.assertTrue(decode(frame).version_rolling_allowed)

    def test_malformed_frames(self):
        f = encode(JOB)
        long_nonce = encode(SHARE)[6:-3] + b"\x21" + bytes(33)
        for bad in (b"", f[:-1], f + b"x", b"\x00\x00" + f[2:], b"\x01" + f[1:],
                    f[:2] + b"\x15" + f[3:], f[:14] + b"\x02" + f[15:],
                    f[:3] + b"\x1a" + f[4:] + b"x", f[:3] + b"\x18" + f[4:-1],
                    bytes.fromhex("00801b3a0000") + long_nonce):
            with self.subTest(frame=bad.hex()), self.assertRaises(ValueError):
                decode(bad)

    def test_reject_out_of_range_fields(self):
        for bad in (replace(PREV, prev_hash=bytes(31)), replace(SHARE, nonce=1 << 32),
                    replace(SHARE, extranonce=bytes(33)), replace(SHARE, ntime=-1),
                    replace(JOB, merkle_path=(bytes(31),)), replace(JOB, merkle_path=(bytes(32),) * 256),
                    replace(JOB, coinbase_tx_prefix=bytes(65536))):
            with self.assertRaises(ValueError):
                encode(bad)


class Reconstruction(unittest.TestCase):
    def test_bitcoin_genesis(self):
        prefix = bytes.fromhex("0100000001" + "00" * 32 + "ffffffff4d04ffff001d")
        suffix = b"The Times 03/Jan/2009 Chancellor on brink of second bailout for banks" + bytes.fromhex(
            "ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962"
            "e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000")
        job = NewExtendedMiningJob(1, 2, None, 1, False, (), prefix, suffix)
        prev = SetNewPrevHash(1, 2, bytes(32), 1231006505, 0x1D00FFFF)
        share = SubmitSharesExtended(1, 3, 2, 2083236893, 1231006505, 1, b"\x04\x45")
        _, header = reconstruct(*(decode(encode(m)) for m in (job, prev, share)),
                                b"\x01", extranonce_size=2)
        self.assertEqual(len(header), 80)
        self.assertEqual(sha256(sha256(header).digest()).digest()[::-1].hex(),
                         "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f")

    def test_immediate_job_path_and_version(self):
        path = (bytes(range(32)), bytes(reversed(range(32))))
        job = replace(JOB, job_id=9, min_ntime=13, version_rolling_allowed=True, merkle_path=path)
        share = replace(SHARE, job_id=9, ntime=14, version=0x20000020)
        coinbase, header = reconstruct(decode(encode(job)), PREV, share, b"\x07")
        self.assertEqual(coinbase, bytes.fromhex("0100000001070506ab"))
        self.assertEqual(header[:36], bytes.fromhex("20000020") + PREV.prev_hash)
        root = b""
        for item in (coinbase, *path):
            root = sha256(sha256(root + item).digest()).digest()
        self.assertEqual(header[36:68], root)

    def test_wrong_job_channel_time_version_and_extranonce(self):
        for job, prev, share in (
            (JOB, PREV, replace(SHARE, channel_id=2)),
            (JOB, replace(PREV, job_id=3), SHARE),
            (JOB, PREV, replace(SHARE, job_id=3)),
            (JOB, PREV, replace(SHARE, ntime=11)),
            (replace(JOB, min_ntime=11), replace(PREV, job_id=3), SHARE),
            (replace(JOB, min_ntime=12), PREV, SHARE),
            (replace(JOB, min_ntime=13), replace(PREV, job_id=3), SHARE),
            (JOB, PREV, replace(SHARE, version=0x20000020)),
            (replace(JOB, version_rolling_allowed=True), PREV, replace(SHARE, version=0x20000001)),
            (JOB, PREV, replace(SHARE, extranonce=b"")),
            (replace(JOB, coinbase_tx_prefix=bytes.fromhex("010000000001")), PREV, SHARE),
        ):
            with self.subTest(job=job, prev=prev, share=share), self.assertRaises(ValueError):
                reconstruct(job, prev, share, b"", extranonce_size=2)
