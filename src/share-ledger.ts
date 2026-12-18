import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { base64, hex } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import {
  arkade, Extension, networks, RestIndexerProvider, RestOperatorProvider, UnknownPacket,
} from '@arkade-os/sdk';
import artifact from '../ShareLedger.json' with { type: 'json' };
import type { AnyRecord } from './util.ts';

function metaFor(spec: AnyRecord): AnyRecord {
  const key = hex.decode(spec.operator);
  const program = arkade.programFromArtifact(artifact as any, { singleOperatorKey: true });
  const args = {
    rescue: hex.decode(spec.rescue), jobsRoot: hex.decode(spec.jobsRoot), limit: BigInt(spec.limit),
  };
  const tree: any = new arkade.ArkadeProgramScript(program, { ...args, operatorKey: key }, { operatorKey: key });
  const fn = tree.functionByName('credit');
  const tweaked = arkade.computeArkadeScriptPublicKey(key, fn.arkadeScript);
  assert.equal(hex.encode(fn.leafScript), '20' + hex.encode(tweaked) + 'ac');
  const script = hex.encode(tree.pkScript);
  const address = tree.address(networks.regtest.hrp, key).encode();
  assert.match(address, /^tark1/);
  return { script, address, operatorLeaf: hex.encode(fn.leafScript) };
}

const decode = (str: string) => Transaction.fromPSBT(base64.decode(str), { allowUnknownOutputs: true });
const raw = (t: any) => hex.encode(t.unsignedTx);

function bits(t: any): Uint8Array | undefined {
  try {
    return Extension.fromTx(t).getPacketByType(114)?.serialize();
  } catch (e: any) {
    if (e?.name !== 'ExtensionNotFoundError') throw e;
    return undefined;
  }
}

function checkStep(parent: any, vout: number, step: AnyRecord, slot: number): any {
  const tx = decode(step.arkPsbt);
  const cp = decode(step.checkpointPsbt);
  const old = parent.getOutput(vout);
  const script = metaScript(step);
  assert.equal(hex.encode(old.script!), script);
  assert.equal(old.amount, 20000n);
  assert.equal(tx.id, step.txid);
  assert.equal(tx.inputsLength, 1);
  assert.equal(cp.inputsLength, 1);
  assert.equal(hex.encode(cp.getInput(0).txid!), parent.id);
  assert.equal(cp.getInput(0).index, vout);
  assert.equal(hex.encode(tx.getInput(0).txid!), cp.id);
  assert.equal(tx.getInput(0).index, 0);
  assert.equal(tx.outputsLength, 3);
  assert.equal(hex.encode(tx.getOutput(0).script!), script);
  assert.equal(tx.getOutput(0).amount, old.amount);
  const state = Uint8Array.from(bits(parent) ?? new Uint8Array(132));
  assert.equal(state.length, 132);
  assert.equal(state[slot], 0);
  state[slot] = 1;
  state[128] = state[128]! + 1;
  assert.equal(hex.encode(bits(tx)!), hex.encode(state));
  return tx;
}

let cachedMeta: AnyRecord | undefined;
function metaScript(step: AnyRecord): string {
  assert(cachedMeta, 'ledger metadata was not initialized');
  return cachedMeta.script;
}

export async function runLedger(r: AnyRecord): Promise<AnyRecord> {
  const { spec } = r;
  const meta = describeLedger(spec);
  if (r.action === 'describe') return meta;
  if (r.action === 'audit') return auditLedger(r);
  assert.match(r.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const provider = new RestOperatorProvider(r.url);
  const indexer = new RestIndexerProvider(r.url);
  const info = await provider.getInfo();
  assert.equal(info.network, 'regtest');
  assert.equal(info.signerPubkey.slice(-64), spec.operator);
  async function find(txid: string, vout?: number): Promise<AnyRecord> {
    for (let i = 0; i < 50; i++) {
      const { vtxos } = await indexer.getVtxos({ scripts: [meta.script], spendableOnly: true });
      const v = (vtxos as AnyRecord[]).find(o => o.txid === txid &&
        (vout === undefined || vout === o.vout) && !o.isSpent && !o.isUnrolled && o.value === 20000);
      if (v) return v;
      await sleep(100);
    }
    throw new Error('ledger VTXO missing from indexer ' + txid);
  }
  const v = await find(r.txid, r.vout);
  const [encoded] = (await indexer.getVirtualTxs([v.txid])).txs;
  const parent = decode(encoded!);
  assert.equal(parent.id, v.txid);
  assert.equal(hex.encode(parent.getOutput(v.vout).script!), meta.script);
  if (r.action === 'funding') {
    assert.equal(bits(parent), undefined);
    return { psbt: encoded, vout: v.vout, txid: v.txid };
  }
  assert.equal(r.action, 'credit');
  const sdk = await arkade.Arkade.connect({ arkade: provider, indexer, network: networks.regtest });
  const program = arkade.programFromArtifact(artifact as any, { singleOperatorKey: true });
  const args = {
    rescue: hex.decode(spec.rescue), jobsRoot: hex.decode(spec.jobsRoot), limit: BigInt(spec.limit),
  };
  const contract: any = sdk.contract(program, args);
  assert.equal(hex.encode(contract.pkScript), meta.script);
  const src = {
    txid: v.txid, vout: v.vout, value: v.value, script: meta.script, sourceTx: parent.unsignedTx,
  };
  const { slot, miner, prefix, nonce, proof } = r.ticket;
  const state = Uint8Array.from(bits(parent) ?? new Uint8Array(132));
  state[slot] = 1;
  state[128] = state[128]! + 1;
  const send = (ticket: AnyRecord, packet: any = state): Promise<any> => contract.functions.credit({
    arkadeScript: [
      BigInt(ticket.slot), hex.decode(ticket.miner), hex.decode(ticket.prefix),
      hex.decode(ticket.nonce), hex.decode(ticket.proof),
    ],
  }).from(src as any).withPacket(new UnknownPacket(114, packet as any))
    .to([{ script: contract.pkScript, amount: 20000n }]).send();
  const refused: AnyRecord[] = [];
  async function refuse(name: string, ticket: AnyRecord, packet?: Uint8Array): Promise<void> {
    try {
      await send(ticket, packet);
    } catch (e: any) {
      if (!/failed to execute arkade script|arkade script execution failed/i.test(e.message)) throw e;
      refused.push({ name, reason: e.message.slice(0, 320) });
      return;
    }
    throw new Error('operator accepted ' + name);
  }
  if (r.test) {
    await refuse('invalid proof of work', { ...r.ticket, nonce: r.test.invalidNonce });
    await refuse('changed beneficiary', { ...r.ticket, miner: r.test.otherKey });
    const replay = Uint8Array.from(bits(parent)!);
    replay[128] = replay[128]! + 1;
    await refuse('replayed credit', r.test.replay, replay);
    const bad = state.slice();
    bad[r.test.replay.slot] = 0;
    await refuse('removed prior credit', r.ticket, bad);
  }
  if (r.closed) {
    await refuse('credit after closure', r.ticket);
    return refused as any;
  }
  const res = await send({ slot, miner, prefix, nonce, proof });
  assert.equal(res.signedCheckpointTxs.length, 1);
  const step = {
    slot, txid: res.txid, arkPsbt: res.signedArkTx,
    checkpointPsbt: res.signedCheckpointTxs[0], refused,
  };
  checkStep(parent, v.vout, step, slot);
  await find(step.txid, 0);
  return step;
}

export function describeLedger(spec: AnyRecord): AnyRecord {
  const meta = metaFor(spec);
  cachedMeta = meta;
  return meta;
}

export function auditLedger(book: AnyRecord): AnyRecord {
  const meta = describeLedger(book.spec);
  assert.deepEqual(meta, book.meta);
  let parent = decode(book.funding.psbt);
  let vout = book.funding.vout;
  assert.equal(parent.id, book.funding.txid);
  assert.equal(bits(parent), undefined);
  const requests: AnyRecord[] = [];
  for (const step of book.steps) {
    requests.push({
      arkPsbt: step.arkPsbt, checkpointPsbt: step.checkpointPsbt, prevRaw: raw(parent),
      prevVout: vout, operator: book.spec.operator, requireSignatures: true,
    });
    parent = checkStep(parent, vout, step, step.slot);
    vout = 0;
  }
  return { txid: parent.id, state: hex.encode(bits(parent)!), requests };
}
