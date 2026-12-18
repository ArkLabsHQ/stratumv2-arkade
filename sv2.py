"""Unencrypted SV2 Mining Protocol frames for one extended channel (spec §§3, 5, 8)."""

from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO


@dataclass(frozen=True)
class NewExtendedMiningJob:
    channel_id: int
    job_id: int
    min_ntime: int | None  # ntime_start in the spec. None marks a future job.
    version: int
    version_rolling_allowed: bool
    merkle_path: tuple[bytes, ...]
    coinbase_tx_prefix: bytes
    coinbase_tx_suffix: bytes


@dataclass(frozen=True)
class SetNewPrevHash:
    channel_id: int
    job_id: int
    prev_hash: bytes
    min_ntime: int
    nbits: int


@dataclass(frozen=True)
class SubmitSharesExtended:
    channel_id: int
    sequence_number: int
    job_id: int
    nonce: int
    ntime: int
    version: int
    extranonce: bytes


Message = NewExtendedMiningJob | SetNewPrevHash | SubmitSharesExtended
JOB, PREVHASH, SUBMIT = 0x1F, 0x20, 0x1B
CHANNEL = b"\x00\x80"
BIP323_MASK = 0x1FFFFFE0


def _uint(n: int, size: int = 4) -> bytes:
    if not 0 <= n < 1 << (8 * size):
        raise ValueError(f"value outside U{8 * size}")
    return n.to_bytes(size, "little")


def _hash(raw: bytes) -> bytes:
    if len(raw) != 32:
        raise ValueError("expected 32-byte U256")
    return raw


def _b032(raw: bytes) -> bytes:
    if len(raw) > 32:
        raise ValueError("extranonce field exceeds 32 bytes")
    return raw


def encode(message: Message) -> bytes:
    m = message
    if isinstance(m, NewExtendedMiningJob):
        kind = JOB
        body = _uint(m.channel_id) + _uint(m.job_id)
        body += b"\x00" if m.min_ntime is None else b"\x01" + _uint(m.min_ntime)
        body += _uint(m.version) + bytes([m.version_rolling_allowed])
        body += _uint(len(m.merkle_path), 1) + b"".join(map(_hash, m.merkle_path))
        for part in (m.coinbase_tx_prefix, m.coinbase_tx_suffix):
            body += _uint(len(part), 2) + part
    elif isinstance(m, SetNewPrevHash):
        kind = PREVHASH
        body = _uint(m.channel_id) + _uint(m.job_id) + _hash(m.prev_hash)
        body += _uint(m.min_ntime) + _uint(m.nbits)
    elif isinstance(m, SubmitSharesExtended):
        kind = SUBMIT
        body = _uint(m.channel_id) + _uint(m.sequence_number) + _uint(m.job_id)
        body += _uint(m.nonce) + _uint(m.ntime) + _uint(m.version)
        body += _uint(len(m.extranonce), 1) + _b032(m.extranonce)
    else:
        raise ValueError("unsupported message")
    return CHANNEL + bytes([kind]) + _uint(len(body), 3) + body


def decode(frame: bytes) -> Message:
    """Decode exactly one base-protocol channel frame, with no negotiated extensions."""
    data = BytesIO(frame)

    def take(size: int) -> bytes:
        raw = data.read(size)
        if len(raw) != size:
            raise ValueError("truncated frame")
        return raw

    def uint(size: int = 4) -> int:
        return int.from_bytes(take(size), "little")

    if take(2) != CHANNEL:
        raise ValueError("expected SV2 base channel frame")
    kind = uint(1)
    if uint(3) != len(frame) - 6:
        raise ValueError("incorrect payload length")
    if kind == JOB:
        channel, job, present = uint(), uint(), uint(1)
        if present > 1:
            raise ValueError("invalid OPTION length")
        start = uint() if present else None
        version, rolling = uint(), bool(uint(1) & 1)
        path = tuple(take(32) for _ in range(uint(1)))
        msg = NewExtendedMiningJob(channel, job, start, version, rolling, path,
                                   take(uint(2)), take(uint(2)))
    elif kind == PREVHASH:
        msg = SetNewPrevHash(uint(), uint(), take(32), uint(), uint())
    elif kind == SUBMIT:
        msg = SubmitSharesExtended(uint(), uint(), uint(), uint(), uint(), uint(),
                                   _b032(take(uint(1))))
    else:
        raise ValueError("unsupported message type")
    if data.read(1):
        raise ValueError("trailing payload bytes")
    return msg


def _sha256d(data: bytes) -> bytes:
    return sha256(sha256(data).digest()).digest()


def reconstruct(job: NewExtendedMiningJob, prev: SetNewPrevHash, share: SubmitSharesExtended,
                extranonce_prefix: bytes, *, extranonce_size: int | None = None) -> tuple[bytes, bytes]:
    """Rebuild stripped coinbase and header. Caller checks tip, template, payouts and work."""
    if not job.channel_id == prev.channel_id == share.channel_id or job.job_id != share.job_id:
        raise ValueError("wrong channel or job")
    if job.min_ntime is None:
        if job.job_id != prev.job_id:
            raise ValueError("future job not activated")
        start = prev.min_ntime
    else:
        start = job.min_ntime
        if job.job_id == prev.job_id or start < prev.min_ntime:
            raise ValueError("invalid immediate job")
    if share.ntime < start:
        raise ValueError("share precedes job")
    mask = BIP323_MASK if job.version_rolling_allowed else 0
    if (share.version ^ job.version) & ~mask:
        raise ValueError("version outside job mask")
    if extranonce_size is not None and len(share.extranonce) != extranonce_size:
        raise ValueError("wrong negotiated extranonce length")
    coinbase = (job.coinbase_tx_prefix + _b032(extranonce_prefix)
                + _b032(share.extranonce) + job.coinbase_tx_suffix)
    if len(coinbase) < 5 or coinbase[4] != 1:
        raise ValueError("expected stripped, single-input coinbase")
    root = _sha256d(coinbase)
    for sibling in job.merkle_path:
        root = _sha256d(root + _hash(sibling))
    header = _uint(share.version) + _hash(prev.prev_hash) + root
    return coinbase, header + _uint(share.ntime) + _uint(prev.nbits) + _uint(share.nonce)
