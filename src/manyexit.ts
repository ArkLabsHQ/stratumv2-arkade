import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ContractEngine } from './contracts.ts';
import { check, concatBytes, output, saveJson, uint32LE } from './util.ts';
import type { AnyRecord } from './util.ts';

function branch(lab: any, saved: Map<string, string>, commitment: string, leaf: string,
  decoded: Map<string, AnyRecord>): string[] {
  const path: string[] = [];
  let txid = leaf;
  while (txid !== commitment) {
    check(saved.has(txid) && !path.includes(txid), 'disconnected VTXO branch');
    if (!decoded.has(txid)) {
      const tx = lab.rpc('decoderawtransaction', saved.get(txid));
      check(tx.txid === txid && tx.vin.length === 1, 'wrong tree transaction');
      decoded.set(txid, tx);
    }
    path.push(txid);
    txid = decoded.get(txid)!.vin[0].txid;
  }
  check(path.length > 0, 'missing virtual transaction');
  return path.reverse();
}

export function publish(lab: any, tx: AnyRecord, raw: string): AnyRecord {
  const txid = tx.txid;
  const anchor = tx.vout[tx.vout.length - 1];
  check(anchor.scriptPubKey.hex === '51024e73' && anchor.value === 0, 'expected a zero-value P2A output');
  const sponsor = lab.rpc('listunspent', 1, 9_999_999, [], true, { maximumCount: 1 })[0];
  const change = Math.round(sponsor.amount * 100_000_000) - 15_000;
  check(change > 1000, 'insufficient regtest fee reserve');
  const parts: Uint8Array[] = [Uint8Array.of(3, 0, 0, 0, 2)];
  for (const [parent, vout] of [[txid, anchor.n], [sponsor.txid, sponsor.vout]] as Array<[string, number]>) {
    parts.push(Uint8Array.from(Buffer.from(parent, 'hex').reverse()));
    parts.push(uint32LE(vout));
    parts.push(Uint8Array.of(0, 0xfd, 0xff, 0xff, 0xff));
  }
  parts.push(Uint8Array.of(1));
  parts.push(output(change, Uint8Array.from(Buffer.from(sponsor.scriptPubKey, 'hex'))));
  parts.push(new Uint8Array(4));
  const child = concatBytes(...parts);
  const signed = lab.rpc('signrawtransactionwithwallet', Buffer.from(child).toString('hex'), [
    { txid, vout: anchor.n, scriptPubKey: '51024e73', amount: 0 },
  ]);
  const pkg = lab.rpc('submitpackage', [raw, signed.hex]);
  check(pkg.package_msg === 'success', JSON.stringify(pkg));
  const block = lab.rpc('-generate', 1).blocks[0];
  const included = new Set(lab.rpc('getblock', block, 1).tx);
  const packageIds = new Set(Object.values(pkg['tx-results'] as AnyRecord).map((x: any) => x.txid));
  check(packageIds.size === 2 && packageIds.has(txid) &&
    [...packageIds].every(id => included.has(id)), 'unroll package did not confirm');
  return {
    treeTxid: txid, raw, sponsor: signed.hex, package: pkg.package_msg, unrolledIn: block,
  };
}

export function recover(lab: any, record: AnyRecord, labels: string[]): AnyRecord {
  const batch = record.batch;
  const saved = new Map<string, string>();
  for (const node of batch.saved) {
    check(!saved.has(node.txid), 'duplicate saved transaction');
    saved.set(node.txid, node.raw);
  }
  const vtxos = record.vtxos;
  check(labels.length === vtxos.length && vtxos.length >= 2, 'expected one fixture label per miner');
  let last = vtxos.length - 1;
  for (let i = vtxos.length - 1; i >= 0; i--) {
    if (vtxos[i].txid !== vtxos[0].txid) {
      last = i;
      break;
    }
  }
  const decoded = new Map<string, AnyRecord>();
  const published = new Map<string, AnyRecord>();
  const payouts: AnyRecord[] = [];
  for (const i of [0, last]) {
    const coin = vtxos[i];
    const path = branch(lab, saved, batch.commitment, coin.txid, decoded);
    for (const txid of path) {
      if (!published.has(txid)) published.set(txid, publish(lab, decoded.get(txid)!, saved.get(txid)!));
    }
    const utxo = lab.rpc('gettxout', coin.txid, coin.vout);
    check(utxo && utxo.confirmations === 1 && utxo.scriptPubKey.hex === coin.script &&
      Math.round(utxo.value * 100_000_000) === coin.value, 'wrong unrolled coin');
    const owner = new ContractEngine(labels[i]);
    let payout: AnyRecord;
    try {
      payout = owner.call('recover', { operator: record.info.operator, ...coin });
      const early = lab.rpc('testmempoolaccept', [payout.raw])[0]['reject-reason'];
      check(early === 'non-BIP68-final', 'early spend should fail its relative lock');
      payouts.push({ index: i, key: owner.key, path, earlyReject: early, ...payout });
      console.log('Unrolled miner', i, 'via', path.length, 'virtual transactions');
    } finally {
      owner.close();
    }
  }
  lab.rpc('-generate', 4);
  for (const payout of payouts) {
    check(lab.rpc('sendrawtransaction', payout.raw) === payout.txid, 'unexpected exit');
  }
  const block = lab.rpc('-generate', 1).blocks[0];
  for (const payout of payouts) {
    const coin = lab.rpc('gettxout', payout.txid, 0);
    check(coin && coin.confirmations === 1 && coin.scriptPubKey.hex === payout.script &&
      Math.round(coin.value * 100_000_000) === payout.amount, 'unconfirmed withdrawal');
  }
  const result = {
    mode: record.mode, steps: [...published.values()], payouts, confirmedIn: block,
  };
  saveJson(join(lab.folder, record.mode + '-recovery.json'), result);
  console.log('Operator down, withdrawals confirmed for miners', 0, last, block);
  return result;
}
