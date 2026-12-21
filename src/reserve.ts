import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { base64, hex } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { schnorr } from '@noble/curves/secp256k1.js';
import {
  arkade, DefaultVtxo, networks, RestIndexerProvider, RestOperatorProvider, UnknownPacket,
} from '@arkade-os/sdk';
import artifact from '../ReserveLedger.json' with { type: 'json' };
import type { Lab } from './offline.ts';
import { ReceiptSigner } from './receipts.ts';
import { APP_REV, Reference } from './sri-runtime.ts';
import { connect } from './sri-pool.ts';
import { inspect, reconstruct, type Miner } from './sri-miner.ts';
import { extra, KEYS, NAMES, submit } from './sri-round.ts';
import { bitcoinState, fundLedger, nonceFor } from './sri-direct.ts';
import {
  check, concatBytes, randomHex, saveJson, sha256Bytes, uint32LE, type AnyRecord,
} from './util.ts';

const PRICE = 1_000;
const RESERVE = 20_000;

export function reservePlan(info: AnyRecord, prefixes: Uint8Array[]) {
  assert.equal(prefixes.length, 2);
  assert.notDeepEqual(prefixes[0], prefixes[1], 'each miner needs a different job');
  assert.equal(Number(info.unilateralExitDelay), 5);
  const operatorKey = hex.decode(info.operator);
  const miners = KEYS.slice(0, 2).map(key => new DefaultVtxo.Script({
    pubKey: hex.decode(key), serverPubKey: operatorKey,
    csvTimelock: { type: 'blocks', value: 5n },
  }));
  const leaves = prefixes.map((prefix, slot) => {
    assert.equal(prefix.length, 76);
    return sha256Bytes(concatBytes(
      Uint8Array.of(1), uint32LE(slot), miners[slot]!.tweakedPublicKey, prefix,
    ));
  });
  const root = sha256Bytes(concatBytes(Uint8Array.of(2), ...leaves));
  const tickets = prefixes.map((prefix, slot) => ({
    slot, prefix, miner: miners[slot]!, proof: leaves[1 - slot]!,
  }));
  const program = arkade.programFromArtifact(artifact as any, { singleOperatorKey: true });
  const args = { rescue: hex.decode(info.delegate), jobsRoot: root, limit: 2n };
  const tree = new arkade.ArkadeProgramScript(program, { ...args, operatorKey }, { operatorKey });
  return { program, args, tree, miners, root, tickets };
}

async function spendable(
  indexer: RestIndexerProvider, script: Uint8Array, txid: string, value: number, vout?: number,
) {
  for (let i = 0; i < 80; i++) {
    const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(script)], spendableOnly: true });
    const coin = vtxos.find(v => v.txid === txid && v.value === value &&
      (vout === undefined || v.vout === vout) && !v.isSpent && !v.isUnrolled);
    if (coin) return coin;
    await sleep(150);
  }
  throw new Error('Expected spendable reserve or payout missing from the indexer: ' + txid);
}

type Report = (phase: string, detail: string, data?: AnyRecord) => void;

export async function runReserve(lab: Lab, project: string, report: Report): Promise<AnyRecord> {
  const sri = new Reference(project, lab.folder);
  const template = lab.rpc('getblocktemplate', { rules: ['segwit'] });
  const seed = randomHex(32);
  // A normal pool-controlled regtest payout. Neither the template nor the channels
  // have to change when a miner draws from the separate Arkade reserve.
  const poolScript = '5120' + hex.encode(schnorr.getPublicKey(schnorr.utils.randomSecretKey()));
  const address = new ReceiptSigner().addressForCoin(poolScript);
  const jobPlan = { params: { round: seed }, coin: { coin: poolScript } };
  let workers: Miner[] = [];
  try {
    await sri.startPool(poolScript);
    workers = await connect(sri, 'score', address, 2);
    report('mining', 'Two rigs received jobs from the reference pool.', {
      pool: '127.0.0.1:' + sri.port, translator: workers.map(m => '127.0.0.1:' + m.port).join(', '),
      tip: template.height - 1, passed: 'Two Stratum V2 channels',
    });
    // Commit the job and beneficiary before either worker searches for a nonce.
    const prefixes = workers.map(({ job }, i) => {
      inspect(job, template, poolScript);
      const solution = { extra2: extra(seed, KEYS[i]!, i), ntime: job.notify[7], nonce: '00000000' };
      return hex.decode(reconstruct(job, solution).header).slice(0, 76);
    });
    const { program, args, tree, miners, root, tickets } = reservePlan(lab.info, prefixes);
    const provider = new RestOperatorProvider(lab.url);
    const indexer = new RestIndexerProvider(lab.url);
    const info = await provider.getInfo();
    assert.equal(info.network, 'regtest');
    assert.equal(info.signerPubkey.slice(-64), lab.info.operator);
    const sdk = await arkade.Arkade.connect({ arkade: provider, indexer, network: networks.regtest });
    const contract: any = sdk.contract(program, args);
    const script = hex.encode(tree.pkScript);
    assert.equal(hex.encode(contract.pkScript), script);
    const before = bitcoinState(lab);
    const txid = fundLedger(lab, tree.address(networks.regtest.hrp, hex.decode(lab.info.operator)).encode());
    let coin = await spendable(indexer, tree.pkScript, txid, RESERVE);
    const [psbt] = (await indexer.getVirtualTxs([txid])).txs;
    check(psbt, 'missing reserve transaction');
    const funding = { psbt, txid, vout: coin.vout };
    const decode = (value: string) => Transaction.fromPSBT(base64.decode(value), { allowUnknownOutputs: true });
    let parent = decode(psbt);
    assert.equal(parent.id, txid);
    assert.equal(parent.getOutput(coin.vout).amount, BigInt(RESERVE));
    assert.equal(hex.encode(parent.getOutput(coin.vout).script!), script);
    report('funded', 'The pool funded 20,000 sats. Each job locks in a 1,000-sat payout.', {
      balance: RESERVE, funding: txid, root: hex.encode(root), passed: 'Funded reserve and two committed destinations',
    });

    const scoring: AnyRecord[] = [], claims: AnyRecord[] = [], refusals: AnyRecord[] = [];
    const state = new Uint8Array(6);
    for (const ticket of tickets) {
      const i = ticket.slot;
      const row = await submit(sri, workers[i]!, i, template, jobPlan, address, i, 1);
      assert.equal(row.work.header.slice(0, 152), hex.encode(ticket.prefix));
      scoring.push(row);
      report('claiming', 'SRI accepted the share from ' + NAMES[i] + '.', { credit: i });
      state[i] = 1;
      state.set(uint32LE(i + 1), 2);
      const remaining = coin.value - PRICE;
      const send = (t: typeof ticket, nonce: Uint8Array, destination = t.miner.pkScript) =>
        contract.functions.credit({
          arkadeScript: [BigInt(t.slot), t.miner.tweakedPublicKey, t.prefix, nonce, t.proof],
        }).from({
          txid: coin.txid, vout: coin.vout, value: coin.value, script, sourceTx: parent.unsignedTx,
        }).withPacket(new UnknownPacket(114, state.slice())).to([
          { script: destination, amount: BigInt(PRICE) },
          { script: tree.pkScript, amount: BigInt(remaining) },
        ]).send();

      async function refuse(name: string, attempt: () => Promise<unknown>) {
        try {
          await attempt();
        } catch (error: any) {
          const reason = String(error.message);
          assert.match(reason, /failed to execute arkade script|arkade script execution failed/i);
          refusals.push({ name, reason: reason.slice(0, 320) });
          return;
        }
        throw new Error('Arkade accepted ' + name);
      }
      const nonce = hex.decode(row.work.header.slice(152));
      if (i === 0) {
        const bad = nonceFor({ prefix: hex.encode(ticket.prefix) }, false);
        await refuse('invalid work', () => send(ticket, hex.decode(bad)));
        await refuse('redirected payout', () => send(ticket, nonce, miners[1]!.pkScript));
        await refuse('changed beneficiary', () => send({ ...ticket, miner: miners[1]! }, nonce));
      } else {
        const firstNonce = hex.decode(scoring[0]!.work.header.slice(152));
        await refuse('replayed share', () => send(tickets[0]!, firstNonce));
      }
      const result = await send(ticket, nonce);
      assert.equal(result.signedCheckpointTxs.length, 1);
      const claim = {
        txid: result.txid, arkPsbt: result.signedArkTx, checkpointPsbt: result.signedCheckpointTxs[0],
      };
      parent = decode(claim.arkPsbt);
      assert.equal(parent.id, claim.txid);
      await spendable(indexer, ticket.miner.pkScript, claim.txid, PRICE, 0);
      coin = await spendable(indexer, tree.pkScript, claim.txid, remaining, 1);
      claims.push(claim);
      report('claiming', NAMES[i] + ' received 1,000 sats in a miner-owned VTXO.', {
        claim: [KEYS[i], claim.txid], members: [{ key: KEYS[i], amount: PRICE }], balance: remaining,
        passed: NAMES[i] + ' payout and reserve change',
      });
    }
    const after = bitcoinState(lab);
    assert.deepEqual(after, before, 'Bitcoin state changed during funding or payments');
    const record = {
      revision: APP_REV, info: lab.info, template, poolScript, seed,
      scoring, funding, claims, before, after, refusals,
    };
    saveJson(join(lab.folder, 'reserve.json'), record);
    report('claiming', 'Both shares were paid before a block was found.', {
      extraBitcoinTxs: 0, passed: 'Unchanged Bitcoin tip and mempool',
    });
    return record;
  } finally {
    for (const worker of workers) worker.close();
    sri.stop();
  }
}
