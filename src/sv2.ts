import { concatBytes, hash256, sameBytes, uint32LE, uintLE } from './util.ts';

export interface NewExtendedMiningJob {
  channel_id: number;
  job_id: number;
  min_ntime: number | null;
  version: number;
  version_rolling_allowed: boolean;
  merkle_path: Uint8Array[];
  coinbase_tx_prefix: Uint8Array;
  coinbase_tx_suffix: Uint8Array;
}

export interface SetNewPrevHash {
  channel_id: number;
  job_id: number;
  prev_hash: Uint8Array;
  min_ntime: number;
  nbits: number;
}

export interface SubmitSharesExtended {
  channel_id: number;
  sequence_number: number;
  job_id: number;
  nonce: number;
  ntime: number;
  version: number;
  extranonce: Uint8Array;
}

export type Sv2Message = NewExtendedMiningJob | SetNewPrevHash | SubmitSharesExtended;
export const JOB = 0x1f;
export const PREVHASH = 0x20;
export const SUBMIT = 0x1b;
export const CHANNEL = Uint8Array.of(0x00, 0x80);
export const BIP323_MASK = 0x1fffffe0;

function checkedUint(value: number, size = 4): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value >= 2 ** (8 * size)) {
    throw new Error(`value outside U${8 * size}`);
  }
  return uintLE(value, size);
}

function checkedHash(raw: Uint8Array): Uint8Array {
  if (raw.length !== 32) throw new Error('expected 32-byte U256');
  return raw;
}

function checkedExtranonce(raw: Uint8Array): Uint8Array {
  if (raw.length > 32) throw new Error('extranonce field exceeds 32 bytes');
  return raw;
}

export function encode(message: Sv2Message): Uint8Array {
  let kind: number;
  let body: Uint8Array;
  if ('coinbase_tx_prefix' in message) {
    kind = JOB;
    const parts = [
      checkedUint(message.channel_id), checkedUint(message.job_id),
      message.min_ntime === null
        ? Uint8Array.of(0)
        : concatBytes(Uint8Array.of(1), checkedUint(message.min_ntime)),
      checkedUint(message.version),
      Uint8Array.of(message.version_rolling_allowed ? 1 : 0),
      checkedUint(message.merkle_path.length, 1),
      ...message.merkle_path.map(checkedHash),
      checkedUint(message.coinbase_tx_prefix.length, 2), message.coinbase_tx_prefix,
      checkedUint(message.coinbase_tx_suffix.length, 2), message.coinbase_tx_suffix,
    ];
    body = concatBytes(...parts);
  } else if ('prev_hash' in message) {
    kind = PREVHASH;
    body = concatBytes(
      checkedUint(message.channel_id), checkedUint(message.job_id),
      checkedHash(message.prev_hash), checkedUint(message.min_ntime), checkedUint(message.nbits),
    );
  } else {
    kind = SUBMIT;
    body = concatBytes(
      checkedUint(message.channel_id), checkedUint(message.sequence_number),
      checkedUint(message.job_id), checkedUint(message.nonce), checkedUint(message.ntime),
      checkedUint(message.version), checkedUint(message.extranonce.length, 1),
      checkedExtranonce(message.extranonce),
    );
  }
  return concatBytes(CHANNEL, Uint8Array.of(kind), checkedUint(body.length, 3), body);
}

export function decode(frame: Uint8Array): Sv2Message {
  let offset = 0;
  const take = (size: number): Uint8Array => {
    if (offset + size > frame.length) throw new Error('truncated frame');
    const raw = Uint8Array.from(frame.slice(offset, offset + size));
    offset += size;
    return raw;
  };
  const uint = (size = 4): number => {
    const raw = take(size);
    let n = 0;
    for (let i = size - 1; i >= 0; i--) n = n * 256 + raw[i]!;
    return n;
  };
  if (!sameBytes(take(2), CHANNEL)) throw new Error('expected SV2 base channel frame');
  const kind = uint(1);
  if (uint(3) !== frame.length - 6) throw new Error('incorrect payload length');
  let message: Sv2Message;
  if (kind === JOB) {
    const channel = uint();
    const job = uint();
    const present = uint(1);
    if (present > 1) throw new Error('invalid OPTION length');
    const start = present ? uint() : null;
    const version = uint();
    const rolling = (uint(1) & 1) !== 0;
    const path: Uint8Array[] = [];
    const pathCount = uint(1);
    for (let i = 0; i < pathCount; i++) path.push(take(32));
    const prefix = take(uint(2));
    const suffix = take(uint(2));
    message = {
      channel_id: channel, job_id: job, min_ntime: start, version,
      version_rolling_allowed: rolling, merkle_path: path,
      coinbase_tx_prefix: prefix, coinbase_tx_suffix: suffix,
    };
  } else if (kind === PREVHASH) {
    message = {
      channel_id: uint(), job_id: uint(), prev_hash: take(32),
      min_ntime: uint(), nbits: uint(),
    };
  } else if (kind === SUBMIT) {
    const channel = uint(), sequence = uint(), job = uint();
    const nonce = uint(), ntime = uint(), version = uint();
    message = {
      channel_id: channel, sequence_number: sequence, job_id: job,
      nonce, ntime, version, extranonce: checkedExtranonce(take(uint(1))),
    };
  } else {
    throw new Error('unsupported message type');
  }
  if (offset !== frame.length) throw new Error('trailing payload bytes');
  return message;
}

export function reconstruct(
  job: NewExtendedMiningJob,
  prev: SetNewPrevHash,
  share: SubmitSharesExtended,
  extranoncePrefix: Uint8Array,
  options: { extranonce_size?: number } = {},
): { coinbase: Uint8Array; header: Uint8Array } {
  if (!(job.channel_id === prev.channel_id && prev.channel_id === share.channel_id) ||
      job.job_id !== share.job_id) {
    throw new Error('wrong channel or job');
  }
  let start: number;
  if (job.min_ntime === null) {
    if (job.job_id !== prev.job_id) throw new Error('future job not activated');
    start = prev.min_ntime;
  } else {
    start = job.min_ntime;
    if (job.job_id === prev.job_id || start < prev.min_ntime) throw new Error('invalid immediate job');
  }
  if (share.ntime < start) throw new Error('share precedes job');
  const mask = job.version_rolling_allowed ? BIP323_MASK : 0;
  if ((((share.version ^ job.version) >>> 0) & ((~mask) >>> 0)) !== 0) {
    throw new Error('version outside job mask');
  }
  if (options.extranonce_size !== undefined && share.extranonce.length !== options.extranonce_size) {
    throw new Error('wrong negotiated extranonce length');
  }
  const coinbase = concatBytes(
    job.coinbase_tx_prefix, checkedExtranonce(extranoncePrefix),
    checkedExtranonce(share.extranonce), job.coinbase_tx_suffix,
  );
  if (coinbase.length < 5 || coinbase[4] !== 1) {
    throw new Error('expected stripped, single-input coinbase');
  }
  let root = hash256(coinbase);
  for (const sibling of job.merkle_path) root = hash256(concatBytes(root, checkedHash(sibling)));
  const header = concatBytes(
    uint32LE(share.version), checkedHash(prev.prev_hash), root,
    uint32LE(share.ntime), uint32LE(prev.nbits), uint32LE(share.nonce),
  );
  return { coinbase, header };
}
