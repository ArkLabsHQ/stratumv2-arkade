import { schnorr } from '@noble/curves/secp256k1.js';
import { bech32m, hex } from '@scure/base';
import { check } from './util.ts';

export class ReceiptSigner {
  readonly key: string | null;
  private readonly secret: Uint8Array | null;

  constructor(issue = false) {
    if (issue) {
      this.secret = schnorr.utils.randomSecretKey();
      this.key = hex.encode(schnorr.getPublicKey(this.secret));
    } else {
      this.secret = null;
      this.key = null;
    }
  }

  address(msgHex: string): string {
    return bech32m.encode('bcrt', [1, ...bech32m.toWords(hex.decode(msgHex))]);
  }

  addressForCoin(coinHex: string): string {
    return this.address(coinHex.slice(4));
  }

  sign(msgHex: string): string {
    check(this.secret, 'receipt signer was opened for verification only');
    return hex.encode(schnorr.sign(hex.decode(msgHex), this.secret!));
  }

  check(msgHex: string, signatureHex: string, publicKeyHex: string): boolean {
    return schnorr.verify(hex.decode(signatureHex), hex.decode(msgHex), hex.decode(publicKeyHex));
  }
}
