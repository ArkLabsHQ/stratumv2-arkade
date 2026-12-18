import { createInterface } from 'node:readline';
import { claimContract } from './claim-contract.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { arkade, DefaultVtxo, EmulatorPacket, Extension, Proof } from '@arkade-os/sdk';
import { schnorr } from '@noble/curves/secp256k1.js';
import { base64, hex } from '@scure/base';
import { p2tr, RawWitness, SigHash, taprootNumsKey, TaprootControlBlock, Transaction } from '@scure/btc-signer';
import { keyAggExport, keyAggregate } from '@scure/btc-signer/musig2.js';
import many from './Many.json' with {type:'json'};
import pair from './Pair.json' with { type: 'json' };
import solo from './Solo.json' with { type: 'json' };
import delegated from './Delegated.json' with {type:'json'};
import guarded from './Guarded.json' with {type:'json'};

const programs = [null, solo, pair].map(a =>
  a && arkade.programFromArtifact(a, {singleOperatorKey: true}));
const offline = {delegated, guarded, many};
const manyProgram = arkade.programFromArtifact(many, {singleOperatorKey:true});
const targetCache = new Map();
let lastRescue;

function manyArgs(keys, delegate, targets, amounts) {
  assert(!keys.includes(delegate));
  assert.deepEqual(keys,[...keys].sort());
  const id = keys.join('');
  if (lastRescue?.id !== id) {
    const rescue = keyAggExport(keyAggregate(keys.map(k => hex.decode('02'+k))));
    lastRescue = {id, rescue};
  }
  let payoutHash = createHash('sha256').update('sv2/arkade/payouts/v1').digest();
  for (const [i,t] of targets.entries()) {
    const value = Buffer.alloc(8);
    value.writeBigUInt64LE(amounts[i]);
    payoutHash = createHash('sha256').update(payoutHash).update(t.tweakedPublicKey).update(value).digest();
  }
  return {rescue:lastRescue.rescue,delegate:hex.decode(delegate),count:BigInt(keys.length),
          net:amounts.reduce((a,b)=>a+b),payoutHash:Uint8Array.from(payoutHash)};
}
const fixture = process.argv[1]?.endsWith('contracts.mjs') && process.argv[2];
const secret = fixture && createHash('sha256').update('REGTEST-ONLY/' + fixture).digest();
const publicKey = secret && hex.encode(schnorr.getPublicKey(secret));
const control = fn => hex.encode(TaprootControlBlock.encode(fn.tapLeafScript[0]));
const checks = keys => keys.map(k => '20' + k).join('ad') + 'ac';

export function contract({members, operator, mode, delegate, round}) {
  if (mode === 'claims') return claimContract({members,operator,delegate,round});
  const multi = mode === 'many';
  assert(members.length >= 1 && members.length <= (multi ? 100 : 2));
  const keys = members.map(m => m.key);
  assert.equal(new Set([...keys, operator]).size, keys.length + 1);
  const operatorKey = hex.decode(operator);
  const owners = keys.map(k => hex.decode(k));
  const amounts = members.map(({amount}) => {
    assert(Number.isSafeInteger(amount) && amount >= 330);
    return BigInt(amount);
  });
  const batch = Object.hasOwn(offline, mode);
  const targets = owners.map((pubKey,i) => {
    const cacheKey = [batch,operator,keys[i]].join('/');
    if (!targetCache.has(cacheKey)) {
      if (targetCache.size >= 256) targetCache.clear();
      targetCache.set(cacheKey,new DefaultVtxo.Script({
        pubKey, serverPubKey: operatorKey, csvTimelock: {type: 'blocks', value: batch ? 5n : 144n},
      }));
    }
    return targetCache.get(cacheKey);
  });
  const [a, b] = targets.map(t => t.tweakedPublicKey);
  const args = multi ? manyArgs(keys,delegate,targets,amounts) : b ? {
    alice: owners[0], bob: owners[1], aliceProgram: a, bobProgram: b,
    aliceSats: amounts[0], bobSats: amounts[1],
  } : {owner: owners[0], destination: a, sats: amounts[0]};
  const shared = multi || (batch && keys.length === 2);
  const program = multi ? manyProgram : shared ? arkade.programFromArtifact(offline[mode], {singleOperatorKey:true})
                         : programs[keys.length];
  if (shared && mode === 'guarded') {
    assert(![...keys,operator].includes(delegate));
    args.delegate = hex.decode(delegate);
  }
  const tree = new arkade.ArkadeProgramScript(program,
    {...args, operatorKey}, {operatorKey});
  assert.equal(tree.compiled.length, 2);
  const board = tree.functionByName('board');
  const exit = tree.functionByName('exit');
  const tweaked = arkade.computeArkadeScriptPublicKey(operatorKey, board.arkadeScript);
  if (multi) assert.notEqual(delegate,operator);
  const required = shared ? (mode === 'delegated' ? [] : [delegate]) : keys;
  assert.equal(hex.encode(board.leafScript), checks([...required, hex.encode(tweaked)]));
  assert.equal(hex.encode(exit.leafScript), (shared ? '02b400b275' : '0178b275') +
               checks(multi ? [hex.encode(args.rescue)] : keys));
  const expected = p2tr(taprootNumsKey(), tree.compiled.map(f => ({script:f.leafScript})), undefined, true);
  assert.equal(hex.encode(tree.pkScript), hex.encode(expected.script));
  return {tree, board, targets, data:{
    script: hex.encode(board.arkadeScript), coin: hex.encode(tree.pkScript),
    leaf: hex.encode(board.leafScript), control: control(board), operator,
    exitLeaf: hex.encode(exit.leafScript), exitControl: control(exit),
    amount: Number(amounts.reduce((x,y) => x + y, 2000n)),
    outputs: members.map((m,i) => ({amount:m.amount, script:hex.encode(targets[i].pkScript)})),
    ...(multi ? {rescue:hex.encode(args.rescue),payoutHash:hex.encode(args.payoutHash)} :
      {fallback:members.map((m,i) => ({amount:m.amount, script:hex.encode(p2tr(owners[i]).script)}))}),
  }};
}

function register(r, tree, board, c) {
  const message = {
    type:'register', onchain_output_indexes:[], valid_at:0, expire_at:0,
    cosigners_public_keys:['0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'],
  };
  const packet = EmulatorPacket.create([{
    vin:1, script:board.arkadeScript, witness:RawWitness.encode([]),
  }]);
  const coin = {
    txid:r.txid, vout:r.vout, value:c.amount, tapTree:tree.encode(),
    forfeitTapLeafScript:board.tapLeafScript, proofTapLeafScript:board.tapLeafScript,
    operatorKeyTweaks:tree.operatorKeyTweaks(board),
  };
  const outputs = c.outputs.map(o => ({amount:BigInt(o.amount), script:hex.decode(o.script)}));
  const proof = Proof.create(message, [coin], [...outputs, Extension.create([packet]).txOut()]);
  if (r.action === 'intent') {
    assert(secret && r.members.some(m => m.key === publicKey), 'wrong signer');
    for (const i of [0,1]) assert(proof.signIdx(secret, i, [SigHash.ALL]));
  } else {
    for (const part of r.parts) proof.combine(Transaction.fromPSBT(base64.decode(part)));
  }
  return base64.encode(proof.toPSBT());
}

function request(r) {
  if (r.action === 'key') return publicKey;
  if (r.action === 'txid') return Transaction.fromRaw(hex.decode(r.raw)).id;
  if (r.action === 'recover') {
    const owner = hex.decode(publicKey);
    const target = new DefaultVtxo.Script({
      pubKey:owner, serverPubKey:hex.decode(r.operator), csvTimelock:{type:'blocks',value:5n},
    });
    assert.equal(r.script, hex.encode(target.pkScript));
    const [branch, versioned] = target.exit();
    const leaf = versioned.slice(0,-1);
    const amount = BigInt(r.value);
    const tx = new Transaction({version:2});
    tx.addInput({txid:r.txid,index:r.vout,sequence:5,witnessUtxo:{script:target.pkScript,amount}});
    const script = p2tr(owner).script;
    tx.addOutput({amount:amount-1000n,script});
    const digest = tx.preimageWitnessV1(0,[target.pkScript],0,[amount],-1,leaf);
    const sig = schnorr.sign(digest,secret);
    tx.updateInput(0,{finalScriptWitness:[sig,leaf,TaprootControlBlock.encode(branch)]});
    return {txid:tx.id,raw:tx.hex,script:hex.encode(script),amount:r.value-1000};
  }
  const {tree, board, data:c} = contract(r);
  if (r.action === 'contract') return c;
  if (['intent', 'combine'].includes(r.action)) return register(r, tree, board, c);
  const tx = new Transaction({version:2});
  const script = hex.decode(c.coin);
  const amount = BigInt(c.amount);
  tx.addInput({txid:r.txid, index:r.vout, sequence:120, witnessUtxo:{script, amount}});
  for (const o of c.fallback) tx.addOutput({amount:BigInt(o.amount), script:hex.decode(o.script)});
  const leaf = hex.decode(c.exitLeaf);
  const sighash = tx.preimageWitnessV1(0, [script], 0, [amount], -1, leaf);
  if (r.action === 'sign') {
    assert(secret && r.members.some(m => m.key === publicKey), 'wrong signer');
    return hex.encode(schnorr.sign(sighash, secret, new Uint8Array(32)));
  }
  assert.equal(r.action, 'verify');
  assert.equal(r.signatures.length, r.members.length, 'incomplete exit');
  const sigs = r.signatures.map((s,i) => {
    const sig = hex.decode(s);
    assert(schnorr.verify(sig, sighash, hex.decode(r.members[i].key)), 'bad exit signature');
    return sig;
  });
  tx.updateInput(0, {finalScriptWitness:[...sigs.reverse(), leaf, hex.decode(c.exitControl)]});
  return tx.hex;
}

if (process.argv[1]?.endsWith('contracts.mjs')) for await (const line of createInterface({input:process.stdin})) {
  try {
    console.log(JSON.stringify({result:request(JSON.parse(line))}));
  } catch (e) {
    console.log(JSON.stringify({error:e.message}));
  }
}
