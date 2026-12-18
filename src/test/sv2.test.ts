import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decode, encode, reconstruct, type NewExtendedMiningJob, type SetNewPrevHash,
  type SubmitSharesExtended,
} from '../sv2.ts';
import { bytesFromHex, display, hash256 } from '../util.ts';

const JOB: NewExtendedMiningJob = {
  channel_id: 1, job_id: 2, min_ntime: null, version: 0x20000000,
  version_rolling_allowed: false, merkle_path: [],
  coinbase_tx_prefix: bytesFromHex('0100000001'), coinbase_tx_suffix: Uint8Array.of(0xab),
};
const PREV: SetNewPrevHash = {
  channel_id: 1, job_id: 2, prev_hash: Uint8Array.from(Array.from({ length: 32 }, (_, i) => i)),
  min_ntime: 12, nbits: 0x207fffff,
};
const SHARE: SubmitSharesExtended = {
  channel_id: 1, sequence_number: 3, job_id: 2, nonce: 4, ntime: 12,
  version: 0x20000000, extranonce: bytesFromHex('0506'),
};

test('wire layout', () => {
  const examples: Array<[any, string]> = [
    [JOB, '00801f190000 01000000 02000000 00 00000020 00 00 0500 0100000001 0100 ab'],
    [PREV, '008020300000 01000000 02000000 000102030405060708090a0b0c0d0e0f' +
      '101112131415161718191a1b1c1d1e1f 0c000000 ffff7f20'],
    [SHARE, '00801b1b0000 01000000 03000000 02000000 04000000 0c000000 00000020 02 0506'],
  ];
  for (const [msg, raw] of examples) {
    const frame = bytesFromHex(raw.replace(/\s+/g, ''));
    assert.deepEqual(encode(msg), frame);
    assert.deepEqual(decode(frame), msg);
  }
});

test('maximum lengths and bool padding', () => {
  const job: NewExtendedMiningJob = {
    ...JOB, merkle_path: Array.from({ length: 255 }, () => new Uint8Array(32)),
    coinbase_tx_suffix: new Uint8Array(65535),
  };
  const frame = Buffer.from(encode(job));
  frame[19] = 0xfe;
  assert.deepEqual(decode(frame), job);
  frame[19] = 0xff;
  assert((decode(frame) as NewExtendedMiningJob).version_rolling_allowed);
});

test('malformed frames', () => {
  const f = encode(JOB);
  const longNonce = Uint8Array.from([...encode(SHARE).slice(0, 6), 0x21, ...new Array(33).fill(0)]);
  const bad = [
    new Uint8Array(), f.slice(0, -1), Uint8Array.from([...f, 0x78]),
    Uint8Array.from([0x00, 0x00, ...f.slice(2)]),
    Uint8Array.from([0x01, ...f.slice(1)]),
    Uint8Array.from([...f.slice(0, 2), 0x15, ...f.slice(3)]),
    Uint8Array.from([...f.slice(0, 14), 0x02, ...f.slice(15)]),
    Uint8Array.from([...f.slice(0, 3), 0x1a, ...f.slice(4), 0x78]),
    Uint8Array.from([...f.slice(0, 3), 0x18, ...f.slice(4, -1)]),
    Uint8Array.from([...bytesFromHex('00801b3a0000'), ...longNonce]),
  ];
  for (const frame of bad) assert.throws(() => decode(frame));
});

test('reject out-of-range fields', () => {
  const bad = [
    { ...PREV, prev_hash: new Uint8Array(31) },
    { ...SHARE, nonce: 2 ** 32 },
    { ...SHARE, extranonce: new Uint8Array(33) },
    { ...SHARE, ntime: -1 },
    { ...JOB, merkle_path: [new Uint8Array(31)] },
    { ...JOB, merkle_path: Array.from({ length: 256 }, () => new Uint8Array(32)) },
    { ...JOB, coinbase_tx_prefix: new Uint8Array(65536) },
  ];
  for (const value of bad) assert.throws(() => encode(value as any));
});

test('bitcoin genesis', () => {
  const prefix = bytesFromHex('0100000001' + '00'.repeat(32) + 'ffffffff4d04ffff001d');
  const suffix = Uint8Array.from(Buffer.concat([
    Buffer.from('The Times 03/Jan/2009 Chancellor on brink of second bailout for banks'),
    Buffer.from(
      'ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962' +
      'e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000',
      'hex',
    ),
  ]));
  const job: NewExtendedMiningJob = {
    channel_id: 1, job_id: 2, min_ntime: null, version: 1, version_rolling_allowed: false,
    merkle_path: [], coinbase_tx_prefix: prefix, coinbase_tx_suffix: suffix,
  };
  const prev: SetNewPrevHash = {
    channel_id: 1, job_id: 2, prev_hash: new Uint8Array(32), min_ntime: 1231006505, nbits: 0x1d00ffff,
  };
  const share: SubmitSharesExtended = {
    channel_id: 1, sequence_number: 3, job_id: 2, nonce: 2083236893, ntime: 1231006505,
    version: 1, extranonce: bytesFromHex('0445'),
  };
  const { header } = reconstruct(
    decode(encode(job)) as NewExtendedMiningJob,
    decode(encode(prev)) as SetNewPrevHash,
    decode(encode(share)) as SubmitSharesExtended,
    Uint8Array.of(1), { extranonce_size: 2 },
  );
  assert.equal(header.length, 80);
  assert.equal(display(hash256(header)),
    '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f');
});

test('immediate job path and version', () => {
  const path = [
    Uint8Array.from(Array.from({ length: 32 }, (_, i) => i)),
    Uint8Array.from(Array.from({ length: 32 }, (_, i) => 31 - i)),
  ];
  const job: NewExtendedMiningJob = {
    ...JOB, job_id: 9, min_ntime: 13, version_rolling_allowed: true, merkle_path: path,
  };
  const share: SubmitSharesExtended = { ...SHARE, job_id: 9, ntime: 14, version: 0x20000020 };
  const { coinbase, header } = reconstruct(
    decode(encode(job)) as NewExtendedMiningJob, PREV, share, Uint8Array.of(7),
  );
  assert.deepEqual(coinbase, bytesFromHex('0100000001070506ab'));
  assert.deepEqual(header.slice(0, 36), Uint8Array.from(Buffer.concat([
    bytesFromHex('20000020'), PREV.prev_hash,
  ])));
  let root: Uint8Array = new Uint8Array();
  for (const item of [coinbase, ...path]) root = hash256(Uint8Array.from(Buffer.concat([root, item])));
  assert.deepEqual(header.slice(36, 68), root);
});

test('wrong job channel time version and extranonce', () => {
  const cases: Array<[NewExtendedMiningJob, SetNewPrevHash, SubmitSharesExtended]> = [
    [JOB, PREV, { ...SHARE, channel_id: 2 }],
    [JOB, { ...PREV, job_id: 3 }, SHARE],
    [JOB, PREV, { ...SHARE, job_id: 3 }],
    [JOB, PREV, { ...SHARE, ntime: 11 }],
    [{ ...JOB, min_ntime: 11 }, { ...PREV, job_id: 3 }, SHARE],
    [{ ...JOB, min_ntime: 12 }, PREV, SHARE],
    [{ ...JOB, min_ntime: 13 }, { ...PREV, job_id: 3 }, SHARE],
    [JOB, PREV, { ...SHARE, version: 0x20000020 }],
    [{ ...JOB, version_rolling_allowed: true }, PREV, { ...SHARE, version: 0x20000001 }],
    [JOB, PREV, { ...SHARE, extranonce: new Uint8Array() }],
    [{ ...JOB, coinbase_tx_prefix: bytesFromHex('010000000001') }, PREV, SHARE],
  ];
  for (const [job, prev, share] of cases) {
    assert.throws(() => reconstruct(job, prev, share, new Uint8Array(), { extranonce_size: 2 }));
  }
});
