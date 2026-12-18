// Public, keyless submitter. No SRI provider or wallet identity is passed to the SDK.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {base64,hex} from '@scure/base';
import {Transaction} from '@scure/btc-signer';
import {arkade,Extension,networks,RestOperatorProvider,RestIndexerProvider,UnknownPacket} from '@arkade-os/sdk';
import artifact from './ShareLedger.json' with {type:'json'};

const r=JSON.parse(readFileSync(0,'utf8'));
const {operator,rescue,jobsRoot,limit}=r.spec;
const key=hex.decode(operator);
const program=arkade.programFromArtifact(artifact,{singleOperatorKey:true});
const args={rescue:hex.decode(rescue),jobsRoot:hex.decode(jobsRoot),limit:BigInt(limit)};
const tree=new arkade.ArkadeProgramScript(program,{...args,operatorKey:key},{operatorKey:key});
const fn=tree.functionByName('credit');
const tweaked=arkade.computeArkadeScriptPublicKey(key,fn.arkadeScript);
assert.equal(hex.encode(fn.leafScript),'20'+hex.encode(tweaked)+'ac');
const script=hex.encode(tree.pkScript);
const address=tree.address(networks.regtest.hrp,key).encode();
assert.match(address,/^tark1/);
const meta={script,address,operatorLeaf:hex.encode(fn.leafScript)};
const decode=str=>Transaction.fromPSBT(base64.decode(str),{allowUnknownOutputs:true});
const raw=t=>hex.encode(t.unsignedTx);
function bits(t){
  try{return Extension.fromTx(t).getPacketByType(114)?.serialize();}
  catch(e){if(e.name!=='ExtensionNotFoundError')throw e;}
}

function checkStep(parent,vout,step,slot) {
  const tx=decode(step.arkPsbt), cp=decode(step.checkpointPsbt);
  const old=parent.getOutput(vout);
  assert.equal(hex.encode(old.script),script);
  assert.equal(old.amount,20000n);
  assert.equal(tx.id,step.txid);
  assert.equal(tx.inputsLength,1);
  assert.equal(cp.inputsLength,1);
  assert.equal(hex.encode(cp.getInput(0).txid),parent.id);
  assert.equal(cp.getInput(0).index,vout);
  assert.equal(hex.encode(tx.getInput(0).txid),cp.id);
  assert.equal(tx.getInput(0).index,0);
  assert.equal(tx.outputsLength,3);
  assert.equal(hex.encode(tx.getOutput(0).script),script);
  assert.equal(tx.getOutput(0).amount,old.amount);
  const state=Uint8Array.from(bits(parent)??new Uint8Array(132));
  assert.equal(state.length,132);
  assert.equal(state[slot],0);
  state[slot]=1;
  state[128]++;
  assert.equal(hex.encode(bits(tx)),hex.encode(state));
  return tx;
}

async function run(){
  if(r.action==='describe') return meta;
  if(r.action==='audit'){
    assert.deepEqual(meta,r.meta);
    let parent=decode(r.funding.psbt), vout=r.funding.vout;
    assert.equal(parent.id,r.funding.txid);
    assert.equal(bits(parent),undefined);
    const requests=[];
    for(const s of r.steps){
      requests.push({arkPsbt:s.arkPsbt,checkpointPsbt:s.checkpointPsbt,prevRaw:raw(parent),
                     prevVout:vout,operator,requireSignatures:true});
      parent=checkStep(parent,vout,s,s.slot);
      vout=0;
    }
    return {txid:parent.id,state:hex.encode(bits(parent)),requests};
  }
  assert.match(r.url,/^http:\/\/127\.0\.0\.1:\d+$/);
  const provider=new RestOperatorProvider(r.url), indexer=new RestIndexerProvider(r.url);
  const info=await provider.getInfo();
  assert.equal(info.network,'regtest');
  assert.equal(info.signerPubkey.slice(-64),operator);
  async function find(txid,vout){
    for(let i=0;i<50;i++){
      const {vtxos}=await indexer.getVtxos({scripts:[script],spendableOnly:true});
      const v=vtxos.find(o=>o.txid===txid && (vout===undefined||vout===o.vout) &&
        !o.isSpent && !o.isUnrolled && o.value===20000);
      if(v) return v;
      await sleep(100);
    }
    throw Error('ledger VTXO missing from indexer '+txid);
  }
  const v=await find(r.txid,r.vout);
  const [encoded]=(await indexer.getVirtualTxs([v.txid])).txs;
  const parent=decode(encoded);
  assert.equal(parent.id,v.txid);
  assert.equal(hex.encode(parent.getOutput(v.vout).script),script);
  if(r.action==='funding'){
    assert.equal(bits(parent),undefined);
    return {psbt:encoded,vout:v.vout,txid:v.txid};
  }
  assert.equal(r.action,'credit');
  const sdk=await arkade.Arkade.connect({arkade:provider,indexer,network:networks.regtest});
  const contract=sdk.contract(program,args);
  assert.equal(hex.encode(contract.pkScript),script);
  const src={txid:v.txid,vout:v.vout,value:v.value,script,sourceTx:parent.unsignedTx};
  const {slot,miner,prefix,nonce,proof}=r.ticket;
  const state=Uint8Array.from(bits(parent)??new Uint8Array(132));
  state[slot]=1;
  state[128]++;
  const send=(ticket,packet=state)=>contract.functions.credit({arkadeScript:[
      BigInt(ticket.slot),hex.decode(ticket.miner),hex.decode(ticket.prefix),
      hex.decode(ticket.nonce),hex.decode(ticket.proof)
    ]}).from(src).withPacket(new UnknownPacket(114,packet))
       .to([{script:contract.pkScript,amount:20000n}]).send();
  const refused=[];
  async function refuse(name,ticket,packet){
    try{await send(ticket,packet);}
    catch(e){
      assert.match(e.message,/failed to execute arkade script|arkade script execution failed/i);
      refused.push({name,reason:e.message.slice(0,320)});
      return;
    }
    throw Error('operator accepted '+name);
  }
  if(r.test){
    await refuse('invalid proof of work',{...r.ticket,nonce:r.test.invalidNonce});
    await refuse('changed beneficiary',{...r.ticket,miner:r.test.otherKey});
    const replay=Uint8Array.from(bits(parent));
    replay[128]++;
    await refuse('replayed credit',r.test.replay,replay);
    const bad=state.slice();
    bad[r.test.replay.slot]=0;
    await refuse('removed prior credit',r.ticket,bad);
  }
  if(r.closed){
    await refuse('credit after closure',r.ticket);
    return refused;
  }
  const res=await send({slot,miner,prefix,nonce,proof});
  assert.equal(res.signedCheckpointTxs.length,1);
  const step={slot,txid:res.txid,arkPsbt:res.signedArkTx,checkpointPsbt:res.signedCheckpointTxs[0],refused};
  checkStep(parent,v.vout,step,slot);
  await find(step.txid,0);
  return step;
}
console.log(JSON.stringify(await run()));
