import { Keypair } from "@stellar/stellar-sdk";
import { computeSerialHash, computeUnitId, sha256 } from "@veritag/sdk";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import { buildProductionBatch } from "../src/services/merkle.js";

async function authenticateKeypair(
  app: ReturnType<typeof createApp>,
  kp: Keypair,
): Promise<string> {
  const chRes = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: kp.publicKey() }),
  });
  const challenge = (await chRes.json()) as { nonce: string; message: string };
  const signature = Buffer.from(kp.sign(Buffer.from(challenge.message, "utf8"))).toString("hex");
  const verRes = await app.request("/v1/auth/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: challenge.nonce, signature }),
  });
  const { token } = (await verRes.json()) as { token: string };
  return token;
}

describe("Marketplace API, badges & partner API keys", () => {
  it("verifies batches of units without incrementing consumer scanCount and serves cacheable JSON/SVG badges", async () => {
    const adminKp = Keypair.random();
    const brandKp = Keypair.random();
    const ownerKp = Keypair.random();
    const repo = new InMemoryRepository();
    const config = {
      ...loadConfig({}),
      registryAdminSecret: adminKp.secret(),
      jwtSecret: "marketplace-jwt-secret-key-32bytes",
      batchEncryptionKey: "marketplace-enc-secret-key-32bytes",
      rateLimitPerMin: 50,
    };
    const app = createApp({ config, repo });

    await repo.upsertBrand({
      address: brandKp.publicKey(),
      admin: brandKp.publicKey(),
      domain: "resale-market.example",
      verified: true,
      createdAt: new Date().toISOString(),
    });

    const built = buildProductionBatch({
      brand: brandKp.publicKey(),
      batchCode: "MKT-2026-01",
      warrantyMonths: 12,
      productMeta: { model: "MKT Watch" },
      serials: ["SN-1", "SN-2"],
      encryptionKeySecret: config.batchEncryptionKey,
    });
    await repo.insertBatch(built.batch, built.units);

    const nowSec = Math.floor(Date.now() / 1000);
    const activeUnitId = computeUnitId(
      brandKp.publicKey(),
      Buffer.from(built.batch.batchId, "hex"),
      computeSerialHash("SN-1"),
    ).toString("hex");

    await repo.upsertUnit({
      unitId: activeUnitId,
      brand: brandKp.publicKey(),
      batchId: built.batch.batchId,
      owner: ownerKp.publicKey(),
      status: "Active",
      activatedAt: nowSec - 100,
      warrantyExpiry: nowSec + 86_400,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 3,
    });

    // Bulk verify active unit (by unitId), inactive unit (by brand/batchId/serial), and unknown unit
    const verifyRes = await app.request("/v1/marketplace/verify-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { unitId: activeUnitId },
          { brand: brandKp.publicKey(), batchId: built.batch.batchId, serial: "SN-2" },
          { unitId: "f".repeat(64) },
        ],
      }),
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as {
      count: number;
      results: Array<{ unitId: string | null; status: string; authentic: boolean; warrantyValid: boolean }>;
    };
    expect(verifyBody.count).toBe(3);
    expect(verifyBody.results[0]!.status).toBe("AuthenticActive");
    expect(verifyBody.results[0]!.authentic).toBe(true);
    expect(verifyBody.results[0]!.warrantyValid).toBe(true);
    expect(verifyBody.results[1]!.status).toBe("AuthenticInactive");
    expect(verifyBody.results[1]!.authentic).toBe(true);
    expect(verifyBody.results[2]!.status).toBe("Unknown");
    expect(verifyBody.results[2]!.authentic).toBe(false);

    // Consumer scanCount must NOT be incremented
    const afterUnit = await repo.getUnit(activeUnitId);
    expect(afterUnit?.scanCount).toBe(3);

    // Rejects > 100 items
    const tooManyRes = await app.request("/v1/marketplace/verify-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: Array.from({ length: 101 }, () => ({ unitId: activeUnitId })),
      }),
    });
    expect(tooManyRes.status).toBe(400);

    // Cacheable JSON badge + ETag 304
    const badgeJsonRes = await app.request(`/v1/marketplace/badge/${activeUnitId}?format=json`);
    expect(badgeJsonRes.status).toBe(200);
    expect(badgeJsonRes.headers.get("cache-control")).toContain("max-age=60");
    const etag = badgeJsonRes.headers.get("etag");
    expect(etag).toBeTruthy();

    const notModifiedRes = await app.request(`/v1/marketplace/badge/${activeUnitId}?format=json`, {
      headers: { "If-None-Match": etag! },
    });
    expect(notModifiedRes.status).toBe(304);

    // Cacheable SVG badge
    const badgeSvgRes = await app.request(`/v1/marketplace/badge/${activeUnitId}?format=svg`);
    expect(badgeSvgRes.status).toBe(200);
    expect(badgeSvgRes.headers.get("content-type")).toContain("image/svg+xml");
    const svgText = await badgeSvgRes.text();
    expect(svgText).toContain("<svg");
    expect(svgText).toContain("AuthenticActive");

    // Admin provisions partner API key with tight per-partner rate limit of 2/min
    const adminToken = await authenticateKeypair(app, adminKp);
    const keyRes = await app.request("/v1/marketplace/api-keys", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ partnerName: "ChronoMarket", rateLimitPerMin: 2 }),
    });
    expect(keyRes.status).toBe(201);
    const { apiKey } = (await keyRes.json()) as { apiKey: string };

    // Invalid X-API-Key -> 401
    const badKeyRes = await app.request(`/v1/marketplace/badge/${activeUnitId}`, {
      headers: { "X-API-Key": "invalid-partner-key" },
    });
    expect(badKeyRes.status).toBe(401);

    // Valid X-API-Key succeeds up to partner limit (2), then 429
    const p1 = await app.request(`/v1/marketplace/badge/${activeUnitId}`, {
      headers: { "X-API-Key": apiKey },
    });
    const p2 = await app.request(`/v1/marketplace/badge/${activeUnitId}`, {
      headers: { "X-API-Key": apiKey },
    });
    const p3 = await app.request(`/v1/marketplace/badge/${activeUnitId}`, {
      headers: { "X-API-Key": apiKey },
    });
    expect(p1.status).toBe(200);
    expect(p1.headers.get("x-ratelimit-limit")).toBe("2");
    expect(p2.status).toBe(200);
    expect(p3.status).toBe(429);
  });
});
