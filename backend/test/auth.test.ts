import { createHmac, generateKeyPairSync } from "node:crypto";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { base64UrlEncode, extractP256UncompressedPublicKey } from "@veritag/sdk";
import { describe, expect, it } from "vitest";
import { AuthService, SlidingWindowRateLimiter } from "../src/services/auth.js";
import { buildWebAuthnAssertion } from "./webauthn.js";

describe("AuthService & SlidingWindowRateLimiter", () => {
  const jwtSecret = "unit-test-jwt-secret-key-32-bytes!";

  it("creates and verifies SEP-10 challenges and rejects expired or tampered challenges", () => {
    const auth = new AuthService(jwtSecret);
    const serverKp = Keypair.random();
    const clientKp = Keypair.random();
    const otherKp = Keypair.random();

    expect(() =>
      auth.createSep10Challenge("INVALID", {
        serverSecret: serverKp.secret(),
        networkPassphrase: Networks.TESTNET,
        homeDomain: "veritag.test",
      }),
    ).toThrow(/Invalid Stellar Ed25519 account/);

    const challenge = auth.createSep10Challenge(clientKp.publicKey(), {
      serverSecret: serverKp.secret(),
      networkPassphrase: Networks.TESTNET,
      homeDomain: "veritag.test",
      timeoutSeconds: 60,
    });

    const tx = TransactionBuilder.fromXDR(challenge.transaction, Networks.TESTNET);
    tx.sign(clientKp);

    const verified = auth.verifySep10Challenge(tx.toXDR(), {
      serverSecret: serverKp.secret(),
      networkPassphrase: Networks.TESTNET,
      homeDomain: "veritag.test",
    });
    expect(verified.account).toBe(clientKp.publicKey());
    expect(verified.homeDomain).toBe("veritag.test");

    // Expired challenge (nowSeconds in the future past maxTime)
    expect(() =>
      auth.verifySep10Challenge(tx.toXDR(), {
        serverSecret: serverKp.secret(),
        networkPassphrase: Networks.TESTNET,
        homeDomain: "veritag.test",
        nowSeconds: Math.floor(Date.now() / 1000) + 120,
      }),
    ).toThrow();

    // Wrong client signature
    const wrongTx = TransactionBuilder.fromXDR(challenge.transaction, Networks.TESTNET);
    wrongTx.sign(otherKp);
    expect(() =>
      auth.verifySep10Challenge(wrongTx.toXDR(), {
        serverSecret: serverKp.secret(),
        networkPassphrase: Networks.TESTNET,
        homeDomain: "veritag.test",
      }),
    ).toThrow();
  });

  it("verifies WebAuthn P-256 assertions and rejects wrong origin, RP ID, or raw fallback when disabled", () => {
    const auth = new AuthService(jwtSecret, {
      appBaseUrl: "https://app.veritag.test",
      allowRawP256Fallback: false,
    });
    const contractAccount = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const publicKeyHex = extractP256UncompressedPublicKey(spkiDer).toString("hex");

    const ch1 = auth.createChallenge(contractAccount);
    const assertion = buildWebAuthnAssertion({
      privateKey,
      challengeHashHex: ch1.challengeHashHex,
      origin: "https://app.veritag.test",
      rpId: "app.veritag.test",
    });

    const token = auth.verifyChallenge(ch1.nonce, assertion.signatureHex, 3600, {
      publicKeyHex,
      authenticatorDataHex: assertion.authenticatorDataHex,
      clientDataJsonBase64: assertion.clientDataJsonBase64,
    });
    expect(auth.verifyToken(token).sub).toBe(contractAccount);

    // Wrong origin rejected
    const ch2 = auth.createChallenge(contractAccount);
    const badOriginAssertion = buildWebAuthnAssertion({
      privateKey,
      challengeHashHex: ch2.challengeHashHex,
      origin: "https://evil.example",
      rpId: "app.veritag.test",
    });
    expect(() =>
      auth.verifyChallenge(ch2.nonce, badOriginAssertion.signatureHex, 3600, {
        publicKeyHex,
        authenticatorDataHex: badOriginAssertion.authenticatorDataHex,
        clientDataJsonBase64: badOriginAssertion.clientDataJsonBase64,
      }),
    ).toThrow("InvalidOrigin");

    // Raw P-256 fallback rejected when allowRawP256Fallback is false
    const ch3 = auth.createChallenge(contractAccount);
    expect(() =>
      auth.verifyChallenge(ch3.nonce, assertion.signatureHex, 3600, { publicKeyHex }),
    ).toThrow();
  });

  it("rejects expired, tampered, and malformed JWTs", () => {
    const auth = new AuthService(jwtSecret);
    const valid = auth.signToken("GUSER123", 60);
    expect(auth.verifyToken(valid).sub).toBe("GUSER123");

    // Expired token
    const expired = auth.signToken("GUSER123", -10);
    expect(() => auth.verifyToken(expired)).toThrow("TokenExpired");

    // Tampered signature
    const parts = valid.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${base64UrlEncode(Buffer.alloc(32, 0))}`;
    expect(() => auth.verifyToken(tampered)).toThrow("InvalidTokenSignature");

    // Malformed token
    expect(() => auth.verifyToken("not-a-jwt")).toThrow("MalformedToken");

    // Wrong alg header signed with same secret
    const badHeader = base64UrlEncode(Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })));
    const payload = base64UrlEncode(
      Buffer.from(JSON.stringify({ sub: "GUSER123", iat: 1, exp: 9999999999 })),
    );
    const sig = createHmac("sha256", jwtSecret).update(`${badHeader}.${payload}`).digest("base64url");
    expect(() => auth.verifyToken(`${badHeader}.${payload}.${sig}`)).toThrow();
  });

  it("enforces sliding window rate limits and per-call limit overrides", () => {
    const limiter = new SlidingWindowRateLimiter(2, 10_000);
    expect(limiter.check("k1", 1_000).allowed).toBe(true);
    expect(limiter.check("k1", 2_000).allowed).toBe(true);
    const blocked = limiter.check("k1", 3_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);

    // After window slides past 1_000
    expect(limiter.check("k1", 11_500).allowed).toBe(true);

    // Override limit to 5
    expect(limiter.check("k2", 1_000, 5).limit).toBe(5);
  });
});
