// oxlint-disable-next-line effecttsgo/node-builtin-import -- verifies the signature with an independent implementation.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";

import { encryptWebPush, p256PublicKey, vapidAuthorization } from "./webPushCrypto.ts";

const bytes = (value: string) => Buffer.from(value, "base64url");

describe("webPushCrypto", () => {
  it("encrypts the RFC 8291 section 5 example to its published bytes", () => {
    const body = encryptWebPush({
      payload: Buffer.from("When I grow up, I want to be a watermelon"),
      receiverPublicKey: bytes(
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      ),
      authSecret: bytes("BTBZMqHH6r4Tts7J_aSIgg"),
      salt: bytes("DGv6ra1nlYgDCS1FRnbzlw"),
      senderPrivateKey: bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    });
    assert.strictEqual(
      Buffer.from(body).toString("base64url"),
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("signs an RFC 8292 token the public key in the header verifies", () => {
    const privateKey = bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
    const header = vapidAuthorization({
      privateKey,
      audience: "https://push.example.net",
      subject: "https://t3.codes",
      expiresAtSeconds: 1_453_523_768,
    });
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
    assert.isNotNull(match);
    const [, head, claims, signature, key] = match!;
    assert.deepStrictEqual(JSON.parse(bytes(head!).toString()), { typ: "JWT", alg: "ES256" });
    assert.deepStrictEqual(JSON.parse(bytes(claims!).toString()), {
      aud: "https://push.example.net",
      exp: 1_453_523_768,
      sub: "https://t3.codes",
    });
    const point = bytes(key!);
    assert.deepStrictEqual(point, Buffer.from(p256PublicKey(privateKey)));
    const publicKey = NodeCrypto.createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
      },
    });
    assert.isTrue(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${head}.${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        bytes(signature!),
      ),
    );
  });
});
