import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {hex} from '@scure/base';
import {keyAggExport,keyAggregate} from '@scure/btc-signer/musig2.js';
import {p2tr,taprootNumsKey,TaprootControlBlock} from '@scure/btc-signer';
import {arkade,Extension} from '@arkade-os/sdk';
import boarding from './ClaimBoard.json' with {type:'json'};
import claims from './Claims.json' with {type:'json'};
import {ClaimTree,leaf} from './claim-tree.mjs';

export const packetType = 113;
const digest = (...items) => items.reduce((h,v)=>h.update(v),createHash('sha256')).digest();
const boardProgram = arkade.programFromArtifact(boarding,{singleOperatorKey:true});
export const claimProgram = arkade.programFromArtifact(claims,{singleOperatorKey:true});
const emptyRoot = Uint8Array.from(new ClaimTree([]).root);
let previous;
const control = f => hex.encode(TaprootControlBlock.encode(f.tapLeafScript[0]));

export function rootFrom(tx) {
  const root = Extension.fromTx(tx).getPacketByType(packetType)?.serialize();
  assert.equal(root?.length,32,'missing claim state');
  return hex.encode(root);
}

export function message(epoch,i,member,dest) {
  const index = Buffer.alloc(4);
  index.writeUInt32LE(i);
  return digest('SV2/Arkade/claim/v1',hex.decode(epoch),index,
                leaf(hex.decode(member.key),member.amount),hex.decode(dest));
}

export function claimContract({members,operator,delegate,round}) {
  const keys = members.map(m=>m.key);
  assert(members.length >= 1 && members.length <= 65536);
  assert.equal(new Set([...keys,operator,delegate]).size,keys.length+2);
  assert.deepEqual([...keys].sort(),keys);
  assert(members.every(m=>m.amount>=330));
  const payouts = new ClaimTree(members);
  const root = Uint8Array.from(payouts.root);
  const net = members.reduce((n,m)=>n+m.amount,0);
  assert(Number.isSafeInteger(net));
  assert.match(round,/^[a-f0-9]{64}$/);
  const epoch = Uint8Array.from(digest('SV2/Arkade/round/v1',hex.decode(round),root,
                                      hex.decode(operator),hex.decode(delegate)));
  const id = keys.join('');
  if (previous?.id !== id) previous = {id,rescue:keyAggExport(keyAggregate(keys.map(k=>hex.decode('02'+k))))};
  const common = {rescue:previous.rescue,delegate:hex.decode(delegate)};
  const operatorKey = hex.decode(operator);
  function script(program,args,name,delay) {
    const tree = new arkade.ArkadeProgramScript(program,{...args,operatorKey},{operatorKey});
    const fn = tree.functionByName(name);
    const key = arkade.computeArkadeScriptPublicKey(operatorKey,fn.arkadeScript);
    assert.equal(hex.encode(fn.leafScript),'20'+delegate+'ad20'+hex.encode(key)+'ac');
    const exit = tree.functionByName('exit');
    assert.equal(hex.encode(exit.leafScript),delay+'b27520'+hex.encode(common.rescue)+'ac');
    assert.equal(tree.compiled.length,2);
    const expected = p2tr(taprootNumsKey(),tree.compiled.map(f=>({script:f.leafScript})),undefined,true);
    assert.equal(hex.encode(tree.pkScript),hex.encode(expected.script));
    return tree;
  }
  const args = {...common,epoch,emptyRoot};
  const target = script(claimProgram,args,'claim','55');
  const tree = script(boardProgram,{...common,net:BigInt(net),root,vault:target.pkScript.slice(2)},'board','02b400');
  const board = tree.functionByName('board');
  const exit = tree.functionByName('exit');
  return {tree,board,targets:[target],args,payouts,data:{
    root:hex.encode(root),epoch:hex.encode(epoch),rescue:hex.encode(common.rescue),
    script:hex.encode(board.arkadeScript),coin:hex.encode(tree.pkScript),operator,
    leaf:hex.encode(board.leafScript),control:control(board),
    exitLeaf:hex.encode(exit.leafScript),exitControl:control(exit),
    amount:net+2000,outputs:[{script:hex.encode(target.pkScript),amount:net}],
  }};
}
