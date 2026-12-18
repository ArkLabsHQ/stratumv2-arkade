import {createInterface} from 'node:readline';
import {bech32m,hex} from '@scure/base';
import {schnorr} from '@noble/curves/secp256k1.js';

// This ephemeral audit key cannot spend the coinbase or any VTXO.
const key = process.argv[2]==='issue' ? schnorr.utils.randomSecretKey() : undefined;
for await(const line of createInterface({input:process.stdin})) {
  try {
    const {action,msg,signature,publicKey}=JSON.parse(line);
    let result;
    if(action==='pub') result=hex.encode(schnorr.getPublicKey(key));
    else if(action==='address') result=bech32m.encode('bcrt',[1,...bech32m.toWords(hex.decode(msg))]);
    else if(action==='sign' && key) result=hex.encode(schnorr.sign(hex.decode(msg),key));
    else if(action==='check') result=schnorr.verify(hex.decode(signature),hex.decode(msg),hex.decode(publicKey));
    else throw Error('unsupported action');
    console.log(JSON.stringify({result}));
  } catch(e) {console.log(JSON.stringify({error:e.message}));}
}
