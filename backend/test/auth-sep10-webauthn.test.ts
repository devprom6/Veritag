import { generateKeyPairSync, sign } from "node:crypto";
import {
  Account,
  Keypair,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { extractP256UncompressedPublicKey } from "@veritag/sdk";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { AuthService } from "../src/services/auth.js";
import { buildWebAuthnAssertion } from "./webauthn.js";

describe("SEP-10 challenge verification", () => {
  const appBaseUrl = "http://localhost:3000";

  function createSep10App() {
    const serverKp = Keypair.random();
    const config = loadConfig({
      APP_BASE_URL: appBaseUrl,
      REGISTRY_ADMIN_SECRET: serverKp.secret(),
    });
    const auth = new AuthService(config.jwtSecret, { appBaseUrl: config.appBaseUrl });
    const app = createApp({ config, auth });
    return { app, auth, config, serverKp };
  }

  function homeDomainFor(config: ReturnType<typeof loadConfig>): string {
    return new URL(config.appBaseUrl).host;
  }

  function buildChallengeXdr(params: {
    serverKp: Keypair;
    clientKp: Keypair;
    networkPassphrase: string;
    homeDomain: string;
    sequence?: string;
    minTime?: number;
    maxTime?: number;
    webAuthDomain?: string | null;
    signWithServer?: boolean;
    signWithClient?: boolean;
  }): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const account = new Account(params.serverKp.publicKey(), params.sequence ?? "-1");
    const builder = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: params.networkPassphrase,
      timebounds: {
        minTime: params.minTime ?? nowSec,
        maxTime: params.maxTime ?? nowSec + 300,
      },
    }).addOperation(
      Operation.manageData({
        source: params.clientKp.publicKey(),
        name: `${params.homeDomain} auth`,
        value: "sep10-test-nonce",
      }),
    );

    if (params.webAuthDomain !== null) {
      builder.addOperation(
        Operation.manageData({
          source: params.serverKp.publicKey(),
          name: "web_auth_domain",
          value: params.webAuthDomain ?? params.homeDomain,
        }),
      );
    }

    const tx = builder.build();
    if (params.signWithServer ?? true) {
      tx.sign(params.serverKp);
    }
    if (params.signWithClient ?? true) {
      tx.sign(params.clientKp);
    }
    return tx.toXDR();
  }

  it("verifies a signed challenge and issues a JWT", async () => {
    const { app, auth, config, serverKp } = createSep10App();
    const clientKp = Keypair.random();
    const homeDomain = homeDomainFor(config);

    const challengeRes = await app.request(
      `/api/auth/sep10/challenge?account=${encodeURIComponent(clientKp.publicKey())}`,
    );
    expect(challengeRes.status).toBe(200);
    const challenge = (await challengeRes.json()) as {
      transaction: string;
      network_passphrase: string;
    };
    expect(challenge.network_passphrase).toBe(config.networkPassphrase);

    const parsed = TransactionBuilder.fromXdr(challenge.transaction, config.networkPassphrase);
    expect(parsed instanceof Transaction).toBe(true);
    if (!(parsed instanceof Transaction)) {
      throw new Error("Expected a non fee bump transaction");
    }
    expect(parsed.sequence).toBe("0");
    parsed.sign(clientKp);

    const tokenRes = await app.request("/api/auth/sep10/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transaction: parsed.toXDR() }),
    });
    expect(tokenRes.status).toBe(200);
    const body = (await tokenRes.json()) as { token: string; account: string };
    expect(body.account).toBe(clientKp.publicKey());
    expect(auth.verifyToken(body.token).sub).toBe(clientKp.publicKey());

    const verified = auth.verifySep10Challenge(parsed.toXDR(), {
      serverSecret: serverKp.secret(),
      networkPassphrase: config.networkPassphrase,
      homeDomain,
    });
    expect(verified.account).toBe(clientKp.publicKey());
    expect(verified.homeDomain).toBe(homeDomain);
    expect(verified.webAuthDomain).toBe(homeDomain);
  });

  it("rejects invalid SEP-10 envelopes", async () => {
    const { app, config, serverKp } = createSep10App();
    const clientKp = Keypair.random();
    const homeDomain = homeDomainFor(config);
    const nowSec = Math.floor(Date.now() / 1000);

    const invalidCases: Array<{ name: string; xdr: string }> = [
      {
        name: "non-zero sequence",
        xdr: buildChallengeXdr({
          serverKp,
          clientKp,
          networkPassphrase: config.networkPassphrase,
          homeDomain,
          sequence: "0",
        }),
      },
      {
        name: "expired timebounds",
        xdr: buildChallengeXdr({
          serverKp,
          clientKp,
          networkPassphrase: config.networkPassphrase,
          homeDomain,
          minTime: nowSec - 600,
          maxTime: nowSec - 300,
        }),
      },
      {
        name: "missing server signature",
        xdr: buildChallengeXdr({
          serverKp,
          clientKp,
          networkPassphrase: config.networkPassphrase,
          homeDomain,
          signWithServer: false,
        }),
      },
      {
        name: "missing client signature",
        xdr: buildChallengeXdr({
          serverKp,
          clientKp,
          networkPassphrase: config.networkPassphrase,
          homeDomain,
          signWithClient: false,
        }),
      },
      {
        name: "missing web_auth_domain operation",
        xdr: buildChallengeXdr({
          serverKp,
          clientKp,
          networkPassphrase: config.networkPassphrase,
          homeDomain,
          webAuthDomain: null,
        }),
      },
      {
        name: "mismatched web_auth_domain",
        xdr: buildChallengeXdr({
          serverKp,
          clientKp,
          networkPassphrase: config.networkPassphrase,
          homeDomain,
          webAuthDomain: "evil.example",
        }),
      },
    ];

    for (const testCase of invalidCases) {
      const res = await app.request("/api/auth/sep10/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transaction: testCase.xdr }),
      });
      expect(res.status, testCase.name).toBe(401);
    }
  });
});

describe("WebAuthn assertion hardening", () => {
  const appBaseUrl = "http://localhost:3000";
  const rpId = "localhost";

  function setup() {
    const auth = new AuthService("test-jwt-secret", { appBaseUrl });
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const publicKeyHex = extractP256UncompressedPublicKey(spkiDer).toString("hex");
    const account = StrKey.encodeContract(Buffer.alloc(32, 9));
    return { auth, privateKey, publicKeyHex, account };
  }

  it("accepts valid assertions and rejects mismatched WebAuthn fields", async () => {
    const { auth, privateKey, publicKeyHex, account } = setup();

    const verify = async (
      overrides: {
        rpId?: string;
        origin?: string;
        flags?: number;
        clientDataType?: string;
        challengeValue?: string;
        rawClientDataJson?: string;
      } = {},
    ): Promise<string> => {
      const challenge = await auth.createChallenge(account);
      const assertion = buildWebAuthnAssertion({
        privateKey,
        challengeHashHex: challenge.challengeHashHex,
        rpId: overrides.rpId ?? rpId,
        origin: overrides.origin ?? appBaseUrl,
        flags: overrides.flags,
        clientDataType: overrides.clientDataType,
        challengeValue: overrides.challengeValue,
        rawClientDataJson: overrides.rawClientDataJson,
      });
      return auth.verifyChallenge(challenge.nonce, assertion.signatureHex, 3600, {
        publicKeyHex,
        authenticatorDataHex: assertion.authenticatorDataHex,
        clientDataJsonBase64: assertion.clientDataJsonBase64,
      });
    };

    const token = await verify();
    expect(auth.verifyToken(token).sub).toBe(account);

    await expect(verify({ origin: "https://evil.example" })).rejects.toThrow("InvalidOrigin");
    await expect(verify({ clientDataType: "webauthn.create" })).rejects.toThrow("InvalidWebAuthnType");
    await expect(verify({ rpId: "evil.example" })).rejects.toThrow("InvalidRpIdHash");
    await expect(verify({ flags: 0x04 })).rejects.toThrow("UserNotPresent");
    await expect(verify({ rawClientDataJson: "{not-json" })).rejects.toThrow("InvalidClientDataJson");
    await expect(verify({ challengeValue: "wrong-challenge" })).rejects.toThrow("ChallengeMismatch");
  });

  it("requires WebAuthn assertions unless the raw P-256 fallback is explicitly enabled", async () => {
    const { auth, privateKey, publicKeyHex, account } = setup();
    const rawSignature = (message: string): string =>
      sign("sha256", Buffer.from(message, "utf8"), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      }).toString("hex");

    const strictChallenge = await auth.createChallenge(account);
    await expect(
      auth.verifyChallenge(strictChallenge.nonce, rawSignature(strictChallenge.message), 3600, {
        publicKeyHex,
      }),
    ).rejects.toThrow("MissingWebAuthnAssertion");

    const legacyAuth = new AuthService("test-jwt-secret", { allowRawP256Fallback: true });
    const legacyChallenge = await legacyAuth.createChallenge(account);
    const token = await legacyAuth.verifyChallenge(
      legacyChallenge.nonce,
      rawSignature(legacyChallenge.message),
      3600,
      { publicKeyHex },
    );
    expect(legacyAuth.verifyToken(token).sub).toBe(account);
  });
});
