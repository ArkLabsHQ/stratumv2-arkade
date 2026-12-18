"""Loopback SV1 worker and offline job verification for the SRI regtest demo."""

import json
import math
import socket
import time
from struct import pack

from pool import BITS, BLOCK_TARGET, ZERO, branch, check, display, field, hash256


def _bytes(value, size=None):
    check(isinstance(value, str), 'expected hexadecimal string')
    raw = bytes.fromhex(value)
    check(len(value) == 2 * len(raw) and (size is None or len(raw) == size),
          'malformed hexadecimal field')
    return raw


def _word(value):
    return int.from_bytes(_bytes(value, 4), 'big')


def _previous(value):
    raw = _bytes(value, 32)
    return b''.join(raw[i:i + 4][::-1] for i in range(0, 32, 4))


def _coinbase(job, extra2):
    params = job['notify']
    return (_bytes(params[2]) + _bytes(job['extra1']) +
            _bytes(extra2, job['size']) + _bytes(params[3]))


def inspect(job, template, script_hex):
    """Rebuild the stripped coinbase before hashing and compare it to a local template."""
    p = job['notify']
    check(isinstance(p, list) and len(p) == 9, 'malformed mining.notify')
    check(isinstance(job['size'], int) and 1 <= job['size'] <= 32, 'invalid extranonce size')
    check(math.isfinite(job['difficulty']) and job['difficulty'] > 0, 'invalid difficulty')
    check(display(_previous(p[1])) == template['previousblockhash'], 'wrong previous block')
    check(_word(p[5]) == template['version'], 'wrong block version')
    check(_word(p[6]) == int(template['bits'], 16) == BITS, 'wrong regtest bits')
    check(template.get('mintime', 0) <= _word(p[7]) <= template['curtime'] + 7200,
          'job time outside template bounds')
    check(tuple(_bytes(h, 32) for h in p[4]) == branch(template['transactions']),
          'wrong Merkle path')
    height = template['height']
    check(17 <= height < 150 * 33, 'unsupported regtest height')
    reward = (5_000_000_000 >> (height // 150)) + sum(t['fee'] for t in template['transactions'])
    check(reward == template['coinbasevalue'], 'incorrect regtest subsidy or fees')
    pay = _bytes(script_hex, 34)
    check(pay[:2] == b'\x51\x20', 'expected a P2TR payout')
    cb = _coinbase(job, '00' * job['size'])
    check(len(cb) >= 51 and cb[:4] in (pack('<I', 1), pack('<I', 2)) and
          cb[4:41] == b'\x01' + ZERO + b'\xff'*4, 'expected a stripped coinbase')
    length = cb[41]
    check(2 <= length <= 100 and len(cb) >= 42 + length + 9, 'bad coinbase script length')
    encoded_height = field(height.to_bytes((height.bit_length() + 8)//8, 'little'))
    check(cb[42:42+length].startswith(encoded_height), 'wrong BIP34 coinbase height')
    start = len(_bytes(p[2]))
    end = start + len(_bytes(job['extra1'])) + job['size']
    check(42 + len(encoded_height) <= start < end <= 42 + length,
          'extranonce must be contained in the coinbase script after the height')
    offset = 42 + length + 4
    expected = [pack('<Q', reward) + field(pay)]
    commitment = template.get('default_witness_commitment')
    if commitment is not None:
        witness = _bytes(commitment, 38)
        check(witness.startswith(bytes.fromhex('6a24aa21a9ed')), 'bad witness commitment')
        expected.append(bytes(8) + field(witness))
    check(cb[offset] == len(expected) and cb[offset+1:-4] in
          (b''.join(expected), b''.join(reversed(expected))),
          'wrong payout, extra output or witness commitment')
    check(int.from_bytes(cb[-4:], 'little') < height, 'non-final coinbase locktime')


def reconstruct(job, solution):
    """Rebuild the exact SV1 candidate header without relying on a miner-reported hash."""
    p = job['notify']
    cb = _coinbase(job, solution['extra2'])
    digest = root = hash256(cb)
    for sibling in p[4]:
        root = hash256(root + _bytes(sibling, 32))
    ntime = _word(solution['ntime'])
    check(ntime == _word(p[7]), 'unexpected time rolling in fixture')
    header = (pack('<I', _word(p[5])) + _previous(p[1]) + root +
              pack('<III', ntime, _word(p[6]), _word(solution['nonce'])))
    return dict(header=header.hex(), hash=display(hash256(header)),
                coinbase=cb.hex(), txid=display(digest))


def solve(job, template, script_hex, extra2_hex, target, block):
    """Select a scoring-only share or the winning block for a deterministic regtest exercise."""
    inspect(job, template, script_hex)
    check(0 < target < (1 << 256), 'invalid share target')
    check(block or target > BLOCK_TARGET + 1, 'share target admits only network blocks')
    candidate = dict(extra2=extra2_hex, ntime=job['notify'][7], nonce='00000000')
    prefix = bytes.fromhex(reconstruct(job, candidate)['header'])[:76]
    for nonce in range(100_000):
        value = int.from_bytes(hash256(prefix + pack('<I', nonce)), 'little')
        if value <= target and (value <= BLOCK_TARGET if block else value >= 1 << 255):
            return dict(candidate, nonce=f'{nonce:08x}')
    raise ValueError('no matching regtest share within the demo nonce budget')


class Miner:
    """A single SV1 session with a local translator and no version rolling."""

    def __init__(self, port, name):
        self.port = port
        self.name = name
        self.job = {}
        self.sequence = 2

    def __enter__(self):
        deadline = time.monotonic() + 30
        while True:
            try:
                self.sock = socket.create_connection(('127.0.0.1', self.port), timeout=4)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.25)
        self.reader = self.sock.makefile('rb')
        try:
            self._send(1, 'mining.subscribe', ['ArkadeRegtest/1.0'])
            self._send(2, 'mining.authorize', [self.name, 'x'])
            authorized = False
            while not authorized or len(self.job) < 4:
                msg = self._read(deadline)
                if msg.get('id') == 1:
                    _, self.job['extra1'], self.job['size'] = msg['result']
                elif msg.get('id') == 2:
                    check(msg.get('result') is True, 'worker authorization failed')
                    authorized = True
                elif msg.get('method') == 'mining.set_difficulty':
                    self.job['difficulty'] = msg['params'][0]
                elif msg.get('method') == 'mining.notify':
                    self.job['notify'] = msg['params']
            return self
        except BaseException:
            self.close()
            raise

    def _send(self, sequence, method, params):
        msg = dict(id=sequence, method=method, params=params)
        self.sock.sendall(json.dumps(msg).encode() + b'\n')

    def _read(self, deadline):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('translator response deadline exceeded')
        self.sock.settimeout(remaining)
        raw = self.reader.readline(262144)
        check(raw.endswith(b'\n'), 'translator disconnected or message exceeds limit')
        message = json.loads(raw)
        check(message.get('error') is None, f"SV1 request failed: {message.get('error')}")
        return message

    def submit(self, solution):
        self.sequence += 1
        self._send(self.sequence, 'mining.submit', [
            self.name, self.job['notify'][0], solution['extra2'], solution['ntime'], solution['nonce']
        ])
        deadline = time.monotonic() + 15
        while True:
            msg = self._read(deadline)
            if msg.get('id') == self.sequence:
                check(msg.get('result') is True, f'translator rejected share: {msg}')
                return msg

    def close(self):
        self.reader.close()
        self.sock.close()

    def __exit__(self, *exc):
        self.close()
