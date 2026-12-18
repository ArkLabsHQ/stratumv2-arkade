"""Local mining peers. The template is supplied by the verifier's own regtest node."""

import json
import subprocess
from collections import Counter
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from struct import pack

import sv2

ROOT = Path(__file__).resolve().parent
ZERO = bytes(32)
WINDOW = 4
MANY_WINDOW = 128
FEE = 2_000
SHARE_TARGET = (3 << 254) - 1
BITS = 0x207FFFFF
BLOCK_TARGET = 0x7FFFFF << (8 * (0x20 - 3))
PREFIX = b'AP'
EXTRA = bytes(4)


def check(ok, message):
    if not ok:
        raise ValueError(message)


def hash256(data):
    return sha256(sha256(data).digest()).digest()


def display(digest):
    return digest[::-1].hex()


def compact(n):
    if n < 253:
        return bytes([n])
    return b'\xfd' + pack('<H', n)


def field(data):
    return compact(len(data)) + data


def output(amount, script):
    return pack('<Q', amount) + field(script)


class Contracts:
    def __init__(self, identity=None):
        cmd = ['node', str(ROOT / 'contracts.mjs')]
        self.proc = subprocess.Popen(cmd + ([identity] if identity else []),
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.key = self.call('key') if identity else None

    def call(self, action, **args):
        self.proc.stdin.write(json.dumps(dict(action=action, **args)) + '\n')
        self.proc.stdin.flush()
        result = json.loads(self.proc.stdout.readline())
        check('error' not in result, result.get('error'))
        return result['result']

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=10)
        self.proc.stdout.close()


def split(window, total, limit=WINDOW):
    weights = Counter(window)
    check(0 < len(window) <= limit and total > 0, 'bad window or amount')
    units = {k: divmod(total * w, len(window)) for k, w in weights.items()}
    ranked = sorted(units, key=lambda k: (-units[k][1], k))
    bonus = set(ranked[:total - sum(q for q, _ in units.values())])
    return [dict(key=k, amount=units[k][0] + int(k in bonus)) for k in sorted(units)]


def branch(transactions):
    layer = [ZERO] + [bytes.fromhex(t['txid'])[::-1] for t in transactions]
    path = []
    while len(layer) > 1:
        if len(layer) % 2:
            layer.append(layer[-1])
        path.append(layer[1])
        layer = [hash256(a + b) for a, b in zip(layer[::2], layer[1::2])]
    return tuple(path)


def coinbase_parts(template, commitment, contracts):
    height = template['height']
    check(17 <= height < 32768, 'unsupported fixture height')
    height_bytes = height.to_bytes((height.bit_length() + 8) // 8, 'little')
    script = field(height_bytes) + field(commitment) + compact(len(PREFIX) + len(EXTRA))
    start = pack('<IB', 2, 1) + ZERO + bytes.fromhex('ffffffff')
    start += compact(len(script) + len(PREFIX) + len(EXTRA)) + script
    outputs = [output(c['amount'], bytes.fromhex(c['coin'])) for c in contracts]
    outputs.append(output(0, bytes.fromhex(template['default_witness_commitment'])))
    end = bytes.fromhex('ffffffff') + compact(len(outputs)) + b''.join(outputs) + bytes(4)
    return start, end


@dataclass(frozen=True)
class Offer:
    parent: bytes
    miner: str
    job: bytes
    prev: bytes


@dataclass(frozen=True)
class Plan:
    offer: Offer
    window: tuple
    groups: tuple
    coins: tuple
    txid: str

    def input(self, index):
        return dict(members=self.groups[index], txid=self.txid, vout=index,
                    operator=self.coins[index]['operator'])


@dataclass(frozen=True)
class Share:
    offer: Offer
    signatures: tuple
    submit: bytes


@dataclass(frozen=True)
class Work:
    coinbase: bytes
    header: bytes

    @property
    def digest(self):
        return hash256(self.header)

    @property
    def value(self):
        return int.from_bytes(self.digest, 'little')

    def block(self, template):
        txs = [bytes.fromhex(t['data']) for t in template['transactions']]
        cb = self.coinbase
        witness = cb[:4] + b'\x00\x01' + cb[4:-4] + b'\x01\x20' + ZERO + cb[-4:]
        return self.header + compact(1 + len(txs)) + witness + b''.join(txs)


def reconstruct(offer, submit):
    job, prev, share = map(sv2.decode, (offer.job, offer.prev, submit))
    check(isinstance(share, sv2.SubmitSharesExtended), 'expected share')
    check(share.ntime == prev.min_ntime, 'outside frozen template time')
    return Work(*sv2.reconstruct(job, prev, share, PREFIX, extranonce_size=len(EXTRA)))


def claim_round(template, parent, miner, window_size):
    return sha256(b'sv2-claims/v1' + bytes.fromhex(template['previousblockhash']) +
                  pack('<II',template['height'],window_size) + parent + bytes.fromhex(miner)).hexdigest()


class Peer:
    def __init__(self, contracts, operator, mode, delegate=None, claim_window=MANY_WINDOW):
        check(mode in ('pair', 'solo', 'delegated', 'guarded', 'many','claims'), 'unknown profile')
        check(bool(delegate) == (mode in ('guarded', 'many','claims')), 'wrong delegate configuration')
        self.window_size = claim_window if mode=='claims' else MANY_WINDOW if mode == 'many' else WINDOW
        check(1 <= self.window_size <= 65536, 'unsupported window')
        self.delegate = delegate
        self.sdk, self.operator, self.mode = contracts, operator, mode
        self.chain = {ZERO: (0, ())}
        self.tip = ZERO

    def plan(self, template, miner, parent=None):
        parent = self.tip if parent is None else parent
        check(parent in self.chain, 'unknown share parent')
        check(miner == bytes.fromhex(miner).hex() and len(miner) == 64, 'noncanonical miner')
        depth, history = self.chain[parent]
        window = (*history, miner)[-self.window_size:]
        unique = len(set(window))
        joint = self.mode in ('many','claims') or (self.mode != 'solo' and unique == 2)
        extra = {}
        if self.mode == 'claims':
            extra['round'] = claim_round(template,parent,miner,self.window_size)
        elif self.mode == 'many':
            check(unique <= 100, 'too many recipients for Many')
        else:
            check(self.mode == 'solo' or unique <= 2, 'shared lab supports two payees')
        txs = template['transactions']
        height = template['height']
        subsidy = 5_000_000_000 >> (height // 150)
        reward = subsidy + sum(tx['fee'] for tx in txs)
        check(template['coinbasevalue'] == reward, 'wrong regtest reward')
        check(int(template['bits'], 16) == BITS, 'wrong regtest difficulty')
        amounts = split(window, reward - FEE * (1 if joint else unique), self.window_size)
        groups = (amounts,) if joint else tuple([m] for m in amounts)
        coins = tuple(self.sdk.call('contract', members=g, operator=self.operator,
                                    mode=self.mode, delegate=self.delegate, **extra) for g in groups)
        check(sum(c['amount'] for c in coins) == reward, 'unallocated sats')
        length = pack('<I',self.window_size) if self.mode == 'claims' else bytes([self.window_size])
        tag = b'ark-sv2-lab/v1/' + self.mode.encode() + length + SHARE_TARGET.to_bytes(32)
        commitment = sha256(tag + parent + bytes.fromhex(miner)).digest()
        left, right = coinbase_parts(template, commitment, coins)
        job = sv2.NewExtendedMiningJob(1, depth + 1, None, template['version'], False,
                                       branch(txs), left, right)
        prev = sv2.SetNewPrevHash(1, job.job_id, bytes.fromhex(template['previousblockhash'])[::-1],
                                  template['curtime'], BITS)
        offer = Offer(parent, miner, sv2.encode(job), sv2.encode(prev))
        return Plan(offer, window, groups, coins, display(hash256(left + PREFIX + EXTRA + right)))

    def inspect(self, template, offer, *, mining=True):
        if mining:
            check(offer.parent == self.tip, 'not best share tip')
        p = self.plan(template, offer.miner, offer.parent)
        check(offer == p.offer, 'job differs from local template or payout')
        return p

    def sign(self, template, offer):
        p = self.inspect(template, offer)
        check(self.mode == 'pair' and len(p.groups[0]) == 2, 'no pre-signing on this profile')
        return self.sdk.call('sign', **p.input(0))

    def verify_exit(self, plan, signatures):
        if self.mode == 'pair' and len(plan.groups[0]) == 2:
            return self.sdk.call('verify', signatures=signatures, **plan.input(0))
        check(not signatures, 'unexpected signatures')
        return None

    def work(self, template, offer, signatures, extra=EXTRA, start=0):
        check(self.sdk.key == offer.miner, 'job credits someone else')
        plan = self.inspect(template, offer)
        self.verify_exit(plan, signatures)
        check(not signatures or extra == EXTRA, 'extranonce breaks signed exit')
        prev = sv2.decode(offer.prev)
        for nonce in range(start, 1 << 32):
            msg = sv2.SubmitSharesExtended(1, prev.job_id, prev.job_id, nonce, prev.min_ntime,
                                          template['version'], extra)
            submit = sv2.encode(msg)
            if reconstruct(offer, submit).value <= SHARE_TARGET:
                return Share(offer, signatures, submit)
        raise ValueError('nonce space exhausted')

    def accept(self, template, share):
        p = self.inspect(template, share.offer, mining=False)
        self.verify_exit(p, share.signatures)
        work = reconstruct(share.offer, share.submit)
        if share.signatures:
            check(display(hash256(work.coinbase)) == p.txid, 'wrong signed outpoint')
        check(work.value <= SHARE_TARGET, 'insufficient PoW')
        check(work.digest not in self.chain, 'duplicate share')
        depth = self.chain[share.offer.parent][0] + 1
        self.chain[work.digest] = (depth, p.window)
        if (-depth, work.digest) < (-self.chain[self.tip][0], self.tip):
            self.tip = work.digest
        return work
