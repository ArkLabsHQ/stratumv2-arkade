// Standalone fixture signer. A miner needs only the initial job and its own key.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {schnorr} from '@noble/curves/secp256k1.js';
import {hex} from '@scure/base';
import {DefaultVtxo} from '@arkade-os/sdk';
import {claimContract,message} from './claim-contract.mjs';

const r = JSON.parse(readFileSync(process.argv[2],'utf8'));
const labels = new Map(['miners.json','more-miners.json'].flatMap(file=>
  Object.entries(JSON.parse(readFileSync(new URL(file,import.meta.url)))).map(([label,key])=>[key,label])));
const {data} = claimContract(r.params);
const tickets = r.params.members.map((member,i)=>{
  const label = labels.get(member.key);
  if (!label) return null;
  const secret = createHash('sha256').update('REGTEST-ONLY/'+label).digest();
  const pubKey = schnorr.getPublicKey(secret);
  if (hex.encode(pubKey)!==member.key) throw Error('wrong fixture signer');
  const target = new DefaultVtxo.Script({pubKey, serverPubKey:hex.decode(r.params.operator),
                                        csvTimelock:{type:'blocks',value:5n}});
  const dest = hex.encode(target.tweakedPublicKey);
  const sign = (m,d) => hex.encode(schnorr.sign(message(data.epoch,i,m,d),secret));
  const ticket = {index:i,dest,sig:sign(member,dest)};
  if (i===Number(process.argv[3]??1)) {
    // Adversarial fixture. Even a cooperative miner cannot inflate its amount or clone the vault.
    ticket.toVault = sign(member,data.outputs[0].script.slice(4));
    ticket.inflated = sign({...member,amount:member.amount+1},dest);
  }
  return ticket;
});
console.log(JSON.stringify(tickets));
