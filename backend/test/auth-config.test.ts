import { createHmac } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import { AuthService } from "../src/services/auth.js";
import { decryptSecret } from "../src/services/merkle.js";

const STRONG_JWT_SECRET = "j".repeat(32);
const STRONG_BATCH_KEY = "b".repeat(32);
const ROTATED_JWT_SECRET = "r".repeat(32);

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function forgeToken(secret: string, headerPart: string, payloadPart: string): string {
  const signingInput = `${headerPart}.${payloadPart}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

async function authenticateKeypair(
  app: ReturnType<typeof createApp>,
  keypair: Keypair,
): Promise<string> {
  const challengeRes = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: keypair.publicKey() }),
  });
  expect(challengeRes.status).toBe(200);
  const challenge = (await challengeRes.json()) as { nonce: string; message: string };
  const signature = Buffer.from(
    keypair.sign(Buffer.from(challenge.message, "utf8")),
  ).toString("hex");
  const verifyRes = await app.request("/v1/auth/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: challenge.nonce, signature }),
  });
  expect(verifyRes.status).toBe(200);
  return ((await verifyRes.json()) as { token: string }).token;
}

describe("backend configuration secret validation", () => {
  it("falls back to JWT_SECRET outside production with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = loadConfig({ STELLAR_NETWORK: "testnet", JWT_SECRET: STRONG_JWT_SECRET });
      expect(config.batchEncryptionKey).toBe(STRONG_JWT_SECRET);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("BATCH_ENCRYPTION_KEY"));
    } finally {
      warn.mockRestore();
    }
  });

  it("requires strong non-default secrets in production and on mainnet", () => {
    const valid = loadConfig({
      NODE_ENV: "production",
      JWT_SECRET: STRONG_JWT_SECRET,
      BATCH_ENCRYPTION_KEY: STRONG_BATCH_KEY,
    });
    expect(valid.jwtSecret).toBe(STRONG_JWT_SECRET);
    expect(valid.batchEncryptionKey).toBe(STRONG_BATCH_KEY);

    expect(() =>
      loadConfig({ NODE_ENV: "production", BATCH_ENCRYPTION_KEY: STRONG_BATCH_KEY }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        JWT_SECRET: "change-me-in-production",
        BATCH_ENCRYPTION_KEY: STRONG_BATCH_KEY,
      }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        JWT_SECRET: "too-short",
        BATCH_ENCRYPTION_KEY: STRONG_BATCH_KEY,
      }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      loadConfig({ STELLAR_NETWORK: "mainnet", JWT_SECRET: STRONG_JWT_SECRET }),
    ).toThrow(/BATCH_ENCRYPTION_KEY/);
    expect(() =>
      loadConfig({
        STELLAR_NETWORK: "mainnet",
        JWT_SECRET: STRONG_JWT_SECRET,
        BATCH_ENCRYPTION_KEY: "change-me-in-production",
      }),
    ).toThrow(/BATCH_ENCRYPTION_KEY/);
    expect(() =>
      loadConfig({
        STELLAR_NETWORK: "mainnet",
        JWT_SECRET: STRONG_JWT_SECRET,
        BATCH_ENCRYPTION_KEY: "too-short",
      }),
    ).toThrow(/BATCH_ENCRYPTION_KEY/);
  });
});

describe("AuthService token and challenge hardening", () => {
  it("verifies well formed tokens and rejects malformed segments", () => {
    const auth = new AuthService(STRONG_JWT_SECRET);
    const valid = auth.signToken("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    expect(auth.verifyToken(valid).sub).toBe(
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    );

    const payload = encodeJson({
      sub: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    for (const header of [
      encodeJson({ alg: "none", typ: "JWT" }),
      encodeJson({ alg: "HS256", typ: "JWS" }),
      encodeJson({ alg: "HS256" }),
      encodeJson(["HS256"]),
      Buffer.from("{not-json", "utf8").toString("base64url"),
    ]) {
      expect(() => auth.verifyToken(forgeToken(STRONG_JWT_SECRET, header, payload))).toThrow(
        "MalformedToken",
      );
    }

    const goodHeader = encodeJson({ alg: "HS256", typ: "JWT" });
    for (const invalidPayload of [
      Buffer.from("{not-json", "utf8").toString("base64url"),
      encodeJson(["payload"]),
      encodeJson({ exp: Math.floor(Date.now() / 1000) + 60 }),
    ]) {
      expect(() =>
        auth.verifyToken(forgeToken(STRONG_JWT_SECRET, goodHeader, invalidPayload)),
      ).toThrow("MalformedToken");
    }
  });

  it("rejects invalid signatures and expired tokens", () => {
    const auth = new AuthService(STRONG_JWT_SECRET);
    const now = Math.floor(Date.now() / 1000);
    const payload = encodeJson({ sub: "GABC", iat: now, exp: now + 60 });
    const header = encodeJson({ alg: "HS256", typ: "JWT" });
    expect(() =>
      auth.verifyToken(forgeToken("x".repeat(32), header, payload)),
    ).toThrow("InvalidTokenSignature");
    expect(() => auth.verifyToken(auth.signToken("GABC", -1))).toThrow("TokenExpired");
  });

  it("bounds challenge storage and prunes expired entries", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const account = Keypair.random().publicKey();
      const auth = new AuthService(STRONG_JWT_SECRET, {
        maxChallenges: 3,
        challengePruneIntervalMs: 1_000,
      });

      const longA = await auth.createChallenge(account, 300);
      const longB = await auth.createChallenge(account, 300);
      const expiresSoon = await auth.createChallenge(account, 1);
      expect(await auth.peekChallenge(longA.nonce)).toBeDefined();
      expect(await auth.peekChallenge(longB.nonce)).toBeDefined();
      expect(await auth.peekChallenge(expiresSoon.nonce)).toBeDefined();

      vi.advanceTimersByTime(2_000);
      const fresh = await auth.createChallenge(account, 300);
      expect(await auth.peekChallenge(expiresSoon.nonce)).toBeUndefined();
      expect(await auth.peekChallenge(longA.nonce)).toBeDefined();
      expect(await auth.peekChallenge(longB.nonce)).toBeDefined();
      expect(await auth.peekChallenge(fresh.nonce)).toBeDefined();

      const overflow = await auth.createChallenge(account, 300);
      expect(await auth.peekChallenge(longA.nonce)).toBeUndefined();
      expect(await auth.peekChallenge(longB.nonce)).toBeDefined();
      expect(await auth.peekChallenge(fresh.nonce)).toBeDefined();
      expect(await auth.peekChallenge(overflow.nonce)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("batch encryption key separation", () => {
  it("keeps encrypted batch secrets readable after JWT secret rotation", async () => {
    const sponsor = Keypair.random();
    const brand = Keypair.random();
    const repo = new InMemoryRepository();

    const initialConfig = {
      ...loadConfig({ JWT_SECRET: STRONG_JWT_SECRET, BATCH_ENCRYPTION_KEY: STRONG_BATCH_KEY }),
      sponsorSecret: sponsor.secret(),
    };
    const initialApp = createApp({ config: initialConfig, repo });
    const initialToken = await authenticateKeypair(initialApp, brand);
    await repo.upsertBrand({
      address: brand.publicKey(),
      admin: brand.publicKey(),
      domain: "batch-key.example",
      verified: true,
      createdAt: new Date().toISOString(),
    });

    const createBatchRes = await initialApp.request("/v1/brands/batches", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${initialToken}`,
      },
      body: JSON.stringify({
        batchCode: "KEY-SEPARATION-001",
        warrantyMonths: 12,
        productMeta: { model: "Key Test" },
        count: 1,
      }),
    });
    expect(createBatchRes.status).toBe(201);
    const { batch } = (await createBatchRes.json()) as { batch: { batchId: string } };

    const rotatedConfig = {
      ...loadConfig({
        JWT_SECRET: ROTATED_JWT_SECRET,
        BATCH_ENCRYPTION_KEY: STRONG_BATCH_KEY,
      }),
      sponsorSecret: sponsor.secret(),
    };
    const rotatedApp = createApp({ config: rotatedConfig, repo });
    const rotatedToken = await authenticateKeypair(rotatedApp, brand);
    const exportRes = await rotatedApp.request(`/v1/brands/batches/${batch.batchId}/export`, {
      headers: { Authorization: `Bearer ${rotatedToken}` },
    });
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as {
      units: Array<{ scratchSecret: string }>;
    };
    expect(typeof exported.units[0]?.scratchSecret).toBe("string");

    const stored = (await repo.getBatchUnits(brand.publicKey(), batch.batchId)).items[0];
    expect(stored?.encryptedSecret).toBeTruthy();
    expect(decryptSecret(stored!.encryptedSecret!, STRONG_BATCH_KEY)).toBe(
      exported.units[0]?.scratchSecret,
    );
    expect(() => decryptSecret(stored!.encryptedSecret!, STRONG_JWT_SECRET)).toThrow();
  });
});
