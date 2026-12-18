import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { schnorr } from '@noble/curves/secp256k1.js';
import { hex } from '@scure/base';
import { DefaultVtxo } from '@arkade-os/sdk';
import { claimContract, message } from './claim-contract.ts';
import { ROOT, isMain, readJson } from './util.ts';
import type { AnyRecord } from './util.ts';

function labels(): Map<string, string> {
  const map = new Map<string, string>();
  for (const file of ['miners.json', 'more-miners.json']) {
    for (const [label, key] of Object.entries(readJson<Record<string, string>>(join(ROOT, file)))) {
      map.set(key, label);
    }
  }
  return map;
}

export function authorize(record: AnyRecord, selectedIndex = 1): Array<AnyRecord | null> {
  const { data } = claimContract(record.params);
  const known = labels();
  return record.params.members.map((member: AnyRecord, i: number) => {
    const label = known.get(member.key);
    if (!label) return null;
    const secret = createHash('sha256').update('REGTEST-ONLY/' + label).digest();
    const pubKey = schnorr.getPublicKey(secret);
    if (hex.encode(pubKey) !== member.key) throw new Error('wrong fixture signer');
    const target = new DefaultVtxo.Script({
      pubKey, serverPubKey: hex.decode(record.params.operator),
      csvTimelock: { type: 'blocks', value: 5n },
    });
    const dest = hex.encode(target.tweakedPublicKey);
    const sign = (m: AnyRecord, d: string) => hex.encode(schnorr.sign(message(data.epoch, i, m, d), secret));
    const ticket: AnyRecord = { index: i, dest, sig: sign(member, dest) };
    if (i === selectedIndex) {
      ticket.toVault = sign(member, data.outputs[0].script.slice(4));
      ticket.inflated = sign({ ...member, amount: member.amount + 1 }, dest);
    }
    return ticket;
  });
}

if (isMain(import.meta.url)) {
  const record = readJson<AnyRecord>(process.argv[2]!);
  const selected = process.argv[3] === undefined ? 1 : Number(process.argv[3]);
  console.log(JSON.stringify(authorize(record, selected)));
}
