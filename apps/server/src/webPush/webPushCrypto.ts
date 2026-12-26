// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto has no ECDH, HKDF or AES-GCM.
import * as NodeCrypto from "node:crypto";

const CURVE = "prime256v1";
const RECORD_SIZE = 4096;
const TAG_LENGTH = 16;
// RFC 8188 ends the last record's plaintext with this delimiter.
const LAST_RECORD = Buffer.from([2]);

const hkdf = (secret: Uint8Array, salt: Uint8Array, info: Uint8Array | string, length: number) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", secret, salt, info, length));

export const sha256Base64Url = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("base64url");

/** Encrypts one message for a browser subscription (RFC 8291, aes128gcm). */
export function encryptWebPush(input: {
  readonly payload: Uint8Array;
  readonly receiverPublicKey: Uint8Array;
  readonly authSecret: Uint8Array;
  /** Both must be fresh for every message. */
  readonly salt: Uint8Array;
  readonly senderPrivateKey: Uint8Array;
}): Uint8Array {
  const sender = NodeCrypto.createECDH(CURVE);
  sender.setPrivateKey(input.senderPrivateKey);
  const senderPublicKey = sender.getPublicKey();
  const shared = sender.computeSecret(input.receiverPublicKey);
  const secret = hkdf(
    shared,
    input.authSecret,
    Buffer.concat([Buffer.from("WebPush: info\0"), input.receiverPublicKey, senderPublicKey]),
    32,
  );
  const key = hkdf(secret, input.salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdf(secret, input.salt, "Content-Encoding: nonce\0", 12);
  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", key, nonce, {
    authTagLength: TAG_LENGTH,
  });
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([
    input.salt,
    recordSize,
    Buffer.from([senderPublicKey.length]),
    senderPublicKey,
    cipher.update(input.payload),
    cipher.update(LAST_RECORD),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** A P-256 private key as 32 bytes. ECDH drops leading zeros, which a JWK must keep. */
export function generateP256PrivateKey(): Uint8Array {
  const ecdh = NodeCrypto.createECDH(CURVE);
  ecdh.generateKeys();
  const key = ecdh.getPrivateKey();
  return Buffer.concat([Buffer.alloc(32 - key.length), key]);
}

export function p256PublicKey(privateKey: Uint8Array): Uint8Array {
  const ecdh = NodeCrypto.createECDH(CURVE);
  ecdh.setPrivateKey(privateKey);
  return ecdh.getPublicKey();
}

/** Whether the bytes are an uncompressed point on P-256, the only form browsers send. */
export function isP256PublicKey(bytes: Uint8Array): boolean {
  if (bytes.length !== 65 || bytes[0] !== 4) return false;
  try {
    NodeCrypto.ECDH.convertKey(bytes, CURVE);
    return true;
  } catch {
    return false;
  }
}

/** The Authorization header that identifies this server to a push service (RFC 8292). */
export function vapidAuthorization(input: {
  readonly privateKey: Uint8Array;
  /** The push service's origin. */
  readonly audience: string;
  readonly subject: string;
  readonly expiresAtSeconds: number;
}): string {
  const publicKey = Buffer.from(p256PublicKey(input.privateKey));
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: input.audience,
    exp: input.expiresAtSeconds,
    sub: input.subject,
  })}`;
  const key = NodeCrypto.createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: Buffer.from(input.privateKey).toString("base64url"),
      x: publicKey.subarray(1, 33).toString("base64url"),
      y: publicKey.subarray(33).toString("base64url"),
    },
  });
  const signature = NodeCrypto.sign("sha256", Buffer.from(unsigned), {
    key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `vapid t=${unsigned}.${signature}, k=${publicKey.toString("base64url")}`;
}
