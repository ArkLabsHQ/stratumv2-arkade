import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { base64, hex } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { auditReserve } from '../reserve-verify.ts';
import { readJson, ROOT, type AnyRecord } from '../util.ts';

const record = readJson<AnyRecord>(join(ROOT, 'evidence', 'reserve', 'reserve.json'));
const copy = () => structuredClone(record);
const mutated = (change: (value: AnyRecord) => void) => {
  const value = copy();
  change(value);
  return value;
};
const decode = (psbt: string) =>
  Transaction.fromPSBT(base64.decode(psbt), { allowUnknownOutputs: true });
const encode = (tx: Transaction) => base64.encode(tx.toPSBT());

test('reserve evidence yields two ordered requests', () => {
  const requests = auditReserve(copy());
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(request => ({
    slot: request.slot,
    prevVout: request.prevVout,
    prevRaw: request.prevRaw,
    header: request.header,
    requireSignatures: request.requireSignatures,
    reserve: request.reserve,
  })), [
    {
      slot: 0,
      prevVout: record.funding.vout,
      prevRaw: hex.encode(decode(record.funding.psbt).unsignedTx),
      header: record.scoring[0].work.header,
      requireSignatures: true,
      reserve: true,
    },
    {
      slot: 1,
      prevVout: 1,
      prevRaw: hex.encode(decode(record.claims[0].arkPsbt).unsignedTx),
      header: record.scoring[1].work.header,
      requireSignatures: true,
      reserve: true,
    },
  ]);
  assert.equal(new Set(requests.map(request => request.miner)).size, 2);
  for (const request of requests) assert.match(request.miner, /^[0-9a-f]{64}$/);
});

test('rejects tampered work and missing acceptance', () => {
  const badWork = mutated(value => {
    const header = value.scoring[0].work.header;
    value.scoring[0].work.header = header.slice(0, -1) + (header.endsWith('0') ? '1' : '0');
  });
  const rejectedSubmit = mutated(value => {
    value.scoring[0].response.result = false;
  });
  const missingCredit = mutated(value => {
    value.scoring[0].channel.shares_accepted = 0;
  });
  assert.throws(() => auditReserve(badWork));
  assert.throws(() => auditReserve(rejectedSubmit));
  assert.throws(() => auditReserve(missingCredit));
});

test('rejects invalid funding output', () => {
  const invalid = copy();
  const outputs = decode(invalid.funding.psbt).outputsLength;
  invalid.funding.vout = (invalid.funding.vout + 1) % outputs;
  assert.throws(() => auditReserve(invalid));
});

test('rejects reordered or replayed claims', () => {
  const reordered = mutated(value => {
    value.claims.reverse();
  });
  const replayed = mutated(value => {
    value.claims[1] = structuredClone(value.claims[0]);
  });
  assert.throws(() => auditReserve(reordered));
  assert.throws(() => auditReserve(replayed));
});

test('rejects altered payout and reserve balances', () => {
  for (const vout of [0, 1]) {
    const altered = mutated(value => {
      const claim = value.claims[0];
      const tx = decode(claim.arkPsbt);
      tx.updateOutput(vout, { amount: tx.getOutput(vout).amount! - 1n }, true);
      claim.arkPsbt = encode(tx);
      claim.txid = tx.id;
    });
    assert.throws(() => auditReserve(altered));
  }
});

test('rejects changed before and after Bitcoin state', () => {
  const changed = mutated(value => {
    value.after.mempool.mempool_sequence += 1;
  });
  assert.throws(() => auditReserve(changed));
});

test('rejects replaced PSBT data', () => {
  const funding = mutated(value => {
    value.funding.psbt = value.claims[0].arkPsbt;
  });
  const checkpoint = mutated(value => {
    value.claims[0].checkpointPsbt = value.claims[1].checkpointPsbt;
  });
  assert.throws(() => auditReserve(funding));
  assert.throws(() => auditReserve(checkpoint));
});

test('rejects missing refusal evidence', () => {
  const missing = mutated(value => {
    value.refusals.pop();
  });
  const duplicate = mutated(value => {
    value.refusals[3] = structuredClone(value.refusals[0]);
  });
  assert.throws(() => auditReserve(missing));
  assert.throws(() => auditReserve(duplicate));
});
