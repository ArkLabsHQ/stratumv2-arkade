import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { base64, hex } from '@scure/base';
import { RawWitness, Transaction } from '@scure/btc-signer';
import { schnorr } from '@noble/curves/secp256k1.js';
import {
  arkade, Batch, EmulatorPacket, Estimator, Extension, networks, Proof, UnknownPacket,
  RestIndexerProvider, RestOperatorProvider, SeedIdentity, TreeSignerSession,
} from '@arkade-os/sdk';
import { contract } from './contracts.ts';
import { packetType, rootFrom } from './claim-contract.ts';
import type { AnyRecord } from './util.ts';

const guardian = new SeedIdentity(new Uint8Array(64).fill(42), { isMainnet: false });

export async function operatorInfo(url: string): Promise<AnyRecord> {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const operator = new RestOperatorProvider(url);
  const info = await operator.getInfo();
  const operatorKey = hex.decode(info.signerPubkey).slice(-32);
  return {
    version: info.version, operator: hex.encode(operatorKey),
    delegate: hex.encode(await guardian.xOnlyPublicKey()), fees: info.fees,
    boardingExitDelay: info.boardingExitDelay, unilateralExitDelay: info.unilateralExitDelay,
    expiry: info.vtxoTreeExpiry,
  };
}

function verifyBranch(parent: any, root: any, children: any[], saved: AnyRecord[]): void {
  const input = root.getInput(0);
  assert.equal(root.inputsLength, 1);
  assert.equal(hex.encode(input.txid), parent.id);
  const prev = parent.getOutput(input.index);
  assert.equal(hex.encode(prev.script.slice(0, 2)), '5120');
  const sig = input.tapKeySig;
  assert(sig && (sig.length === 64 || (sig.length === 65 && sig[64] === 1)), 'unsigned tree');
  const tx = Transaction.fromRaw(root.unsignedTx, { allowUnknownOutputs: true });
  const digest = tx.preimageWitnessV1(0, [prev.script], sig[64] ?? 0, [prev.amount]);
  assert(schnorr.verify(sig.slice(0, 64), digest, prev.script.slice(2)), 'wrong tree signature');
  tx.updateInput(0, { finalScriptWitness: [sig] });
  saved.push({ txid: tx.id, raw: tx.hex });
  for (const [index, child] of children) {
    assert.equal(child.root.getInput(0).index, index);
    verifyBranch(tx, child.root, child.children, saved);
  }
}

export async function settle(request: AnyRecord): Promise<AnyRecord> {
  const { url, params, txid, vout, coin, backup } = request;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const operator = new RestOperatorProvider(url);
  const info = await operator.getInfo();
  assert.equal(info.network, 'regtest');
  assert.equal(Number(info.unilateralExitDelay), 5);
  assert(Number(info.boardingExitDelay) <= 180);
  const operatorKey = hex.decode(info.signerPubkey).slice(-32);
  const delegate = hex.encode(await guardian.xOnlyPublicKey());
  assert.equal(params.operator, hex.encode(operatorKey));
  const many = params.mode === 'many';
  const claims = params.mode === 'claims';
  const signer = claims || many || params.mode === 'guarded' ? guardian : undefined;
  assert.equal(params.delegate, signer ? delegate : null);
  const { tree, board, targets, data } = contract(params);
  assert.deepEqual(data, coin);
  const recipients = targets.map((t: any, i: number) => ({
    address: t.address(networks.regtest.hrp, operatorKey).encode(),
    amount: coin.outputs[i].amount,
  }));
  const outputs = coin.outputs.map((o: AnyRecord) => ({
    script: hex.decode(o.script), amount: BigInt(o.amount),
  }));
  const minimum = Math.ceil(new Estimator(info.fees?.intentFee ?? {}).evaluate(
    [], [{ amount: BigInt(coin.amount) }],
    coin.outputs.map((o: AnyRecord) => ({ ...o, amount: BigInt(o.amount) })), [],
  ).satoshis);
  assert.equal(minimum, 2000, 'unexpected operator fee');
  const input = {
    txid, vout, value: coin.amount, tapTree: tree.encode(),
    forfeitTapLeafScript: board.tapLeafScript, proofTapLeafScript: board.tapLeafScript,
    operatorKeyTweaks: tree.operatorKeyTweaks(board),
  };
  const packet = EmulatorPacket.create([{
    vin: 1, script: board.arkadeScript, witness: RawWitness.encode([]),
  }]);
  const extension = (root?: string) => Extension.create(
    root ? [packet, new UnknownPacket(packetType, hex.decode(root))] : [packet],
  ).txOut();
  const session = TreeSignerSession.random();
  const sessionKey = hex.encode(await session.getPublicKey());
  const message = {
    type: 'register' as const, onchain_output_indexes: [], valid_at: 0, expire_at: 0,
    cosigners_public_keys: [sessionKey],
  };
  async function encodeProof(pays: AnyRecord[], root = coin.root): Promise<string> {
    const unsigned = Proof.create(message, [input], [...pays, extension(root)]);
    const proof = signer ? await signer.sign(unsigned, [0, 1]) : unsigned;
    return base64.encode(proof.toPSBT());
  }
  const rejected: string[] = [];
  const last = outputs.length - 1;
  const transfer = outputs.map((o: AnyRecord, i: number) => ({
    ...o, amount: o.amount + (i === 0 ? -1n : i === last ? 1n : 0n),
  }));
  const redirect = outputs.map((o: AnyRecord, i: number) => i === (many ? last : 0)
    ? { ...o, script: hex.decode('5120' + delegate) } : o);
  const invalid: Array<[AnyRecord[], string?]> = claims
    ? [[outputs, '00'.repeat(32)], [redirect]] : [[transfer], [redirect]];
  for (const wrong of invalid) {
    const proof = await encodeProof(wrong[0]!, wrong[1]);
    try {
      await operator.registerIntent({ proof, message });
    } catch (e: any) {
      assert.match(e.message, /failed to execute arkade script/);
      const expected = rejected.length || many ? 'OP_EQUALVERIFY'
        : claims ? 'opcode=OP_EQUAL ' : 'OP_NUMEQUALVERIFY';
      assert(e.message.includes(expected), e.message);
      rejected.push(e.message);
      continue;
    }
    throw new Error('incorrect payout was admitted');
  }
  console.error('Refused mutations', rejected);
  const proof = await encodeProof(outputs);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 95000);
  try {
    const stream = Batch.prime(operator.getEventStream(abort.signal, [sessionKey, txid + ':' + vout]));
    const id = await operator.registerIntent({ proof, message });
    const handler: any = arkade.createArkadeBatchHandler(
      id, [{ ...input, arkadeScriptBytes: board.arkadeScript }] as any, signer, proof, message, session,
      operator, undefined, networks.regtest, recipients, { minSeconds: 1n },
    );
    const finalize = handler.onBatchFinalization;
    const saved: AnyRecord[] = [];
    let expected: string | undefined;
    handler.onBatchFinalization = async (event: AnyRecord, tree2: any, connectors: any) => {
      const commitment = Transaction.fromPSBT(base64.decode(event.commitmentTx), {
        allowUnknownOutputs: true,
      });
      expected = commitment.id;
      assert(tree2);
      verifyBranch(commitment, tree2.root, tree2.children, saved);
      const actual = new Map<string, bigint>();
      for (const s of saved) {
        const tx = Transaction.fromRaw(hex.decode(s.raw), { allowUnknownOutputs: true });
        for (let i = 0; i < tx.outputsLength; ++i) {
          const out = tx.getOutput(i);
          if (claims && hex.encode(out.script!) === coin.outputs[0].script) {
            assert.equal(rootFrom(tx), coin.root, 'wrong initial claim state');
          }
          if (out.amount) actual.set(hex.encode(out.script!), out.amount);
        }
      }
      for (const o of coin.outputs) assert.equal(actual.get(o.script), BigInt(o.amount), 'missing VTXO');
      writeFileSync(backup, JSON.stringify({ expected, saved, params, txid, vout }), { flush: true });
      await finalize(event, tree2, connectors);
    };
    const commitment = await Batch.join(stream, handler, { abortController: abort });
    assert.equal(commitment, expected);
    return { commitment, minimum, sessionKey, rejected, proof, message, saved };
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

export async function indexed(request: AnyRecord): Promise<AnyRecord[]> {
  const { url, coin, saved } = request;
  const indexer = new RestIndexerProvider(url);
  const results: AnyRecord[] = [];
  for (const o of coin.outputs) {
    let match: AnyRecord | undefined;
    for (let i = 0; i < 60 && !match; i++) {
      const { vtxos } = await indexer.getVtxos({ scripts: [o.script], spendableOnly: true });
      match = (vtxos as AnyRecord[]).find(v =>
        v.value === o.amount && saved.some((s: AnyRecord) => s.txid === v.txid));
      if (!match) await sleep(500);
    }
    assert(match && !match.isSpent && !match.isUnrolled, 'missing spendable VTXO');
    const leaf = Transaction.fromRaw(hex.decode(
      saved.find((s: AnyRecord) => s.txid === match!.txid).raw), { allowUnknownOutputs: true });
    const out = leaf.getOutput(match.vout);
    assert.equal(hex.encode(out.script!), o.script);
    assert.equal(out.amount, BigInt(o.amount));
    results.push({
      txid: match.txid, vout: match.vout, value: match.value, script: o.script,
      virtualStatus: match.virtualStatus,
    });
  }
  return results;
}

export async function runBoard(request: AnyRecord): Promise<AnyRecord> {
  const { url, action } = request;
  if (action === 'info') return operatorInfo(url);
  if (action === 'settle') return settle(request);
  return { results: await indexed(request) } as any;
}
