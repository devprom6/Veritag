import { Keypair } from "@stellar/stellar-sdk";
import { computeSerialHash, computeUnitId, sha256 } from "@veritag/sdk";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import { SlidingWindowRateLimiter } from "../src/services/auth.js";

async function authKeypair(app: ReturnType<typeof createApp>, kp: Keypair): Promise<string> {
  const chRes = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: kp.publicKey() }),
  });
  const ch = (await chRes.json()) as { nonce: string; message: string };
  const sig = Buffer.from(kp.sign(Buffer.from(ch.message, "utf8"))).toString("hex");
  const verRes = await app.request("/v1/auth/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: ch.nonce, signature: sig }),
  });
  const { token } = (await verRes.json()) as { token: string };
  return token;
}

describe("/v1/* negative-path & authorization matrix", () => {
  it("enforces 401/403 guards for auth, admin, owner, and unverified brands", async () => {
    const adminKp = Keypair.random();
    const brandKp = Keypair.random();
    const otherKp = Keypair.random();
    const repo = new InMemoryRepository();
    const config = {
      ...loadConfig({}),
      registryAdminSecret: adminKp.secret(),
      jwtSecret: "authz-test-jwt-secret-key-32bytes",
      batchEncryptionKey: "authz-test-enc-secret-key-32bytes",
    };
    const app = createApp({ config, repo });

    // 401 without Bearer token
    const unauthRes = await app.request("/v1/brands/me");
    expect(unauthRes.status).toBe(401);

    // 401 with invalid Bearer token
    const badJwtRes = await app.request("/v1/brands/me", {
      headers: { Authorization: "Bearer invalid.jwt.token" },
    });
    expect(badJwtRes.status).toBe(401);

    const brandToken = await authKeypair(app, brandKp);
    const otherToken = await authKeypair(app, otherKp);

    // 403 non-admin on /v1/maintenance/ttl-sweep
    const nonAdminSweep = await app.request("/v1/maintenance/ttl-sweep", {
      method: "POST",
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(nonAdminSweep.status).toBe(403);

    // 403 non-owner on /v1/owners/:owner/units
    const nonOwnerUnits = await app.request(`/v1/owners/${brandKp.publicKey()}/units`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(nonOwnerUnits.status).toBe(403);

    // Unverified brand cannot create batches or authorize service centers
    await repo.upsertBrand({
      address: brandKp.publicKey(),
      admin: brandKp.publicKey(),
      domain: "unverified.example",
      verified: false,
      createdAt: new Date().toISOString(),
    });

    const unverifiedBatch = await app.request("/v1/brands/batches", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${brandToken}`,
      },
      body: JSON.stringify({
        batchCode: "UNVER-1",
        warrantyMonths: 12,
        productMeta: "meta",
        count: 1,
      }),
    });
    expect(unverifiedBatch.status).toBe(403);
    expect(((await unverifiedBatch.json()) as { error: string }).error).toBe("BrandNotVerified");

    const unverifiedSc = await app.request("/v1/brands/service-centers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${brandToken}`,
      },
      body: JSON.stringify({ serviceCenter: otherKp.publicKey(), authorized: true }),
    });
    expect(unverifiedSc.status).toBe(403);
    expect(((await unverifiedSc.json()) as { error: string }).error).toBe("BrandNotVerified");
  });

  it("enforces transfer, claim, warranty expiry, revoked service center, Replaced retirement, and unit recall guards", async () => {
    const brandKp = Keypair.random();
    const scKp = Keypair.random();
    const ownerKp = Keypair.random();
    const attackerKp = Keypair.random();
    const repo = new InMemoryRepository();
    const config = {
      ...loadConfig({}),
      jwtSecret: "authz-test-jwt-secret-key-32bytes",
      batchEncryptionKey: "authz-test-enc-secret-key-32bytes",
      rateLimitPerMin: 200,
    };
    const app = createApp({ config, repo });

    await repo.upsertBrand({
      address: brandKp.publicKey(),
      admin: brandKp.publicKey(),
      domain: "guards.example",
      verified: true,
      createdAt: new Date().toISOString(),
    });
    await repo.setServiceCenter(brandKp.publicKey(), scKp.publicKey(), true);

    const brandToken = await authKeypair(app, brandKp);
    const scToken = await authKeypair(app, scKp);
    const ownerToken = await authKeypair(app, ownerKp);
    const attackerToken = await authKeypair(app, attackerKp);

    const batchIdBuf = sha256("GUARD-BATCH");
    const batchId = batchIdBuf.toString("hex");
    await repo.insertBatch(
      {
        brand: brandKp.publicKey(),
        batchId,
        merkleRoot: "a".repeat(64),
        warrantyMonths: 12,
        productMetaHash: "b".repeat(64),
        unitCount: 4,
        recalled: false,
        recallReasonHash: null,
        createdAt: new Date().toISOString(),
      },
      [],
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const mkUnitId = (sn: string) =>
      computeUnitId(brandKp.publicKey(), batchIdBuf, computeSerialHash(sn)).toString("hex");

    const unitActive = mkUnitId("U-ACTIVE");
    const unitMaxClaims = mkUnitId("U-MAX-CLAIMS");
    const unitExpired = mkUnitId("U-EXPIRED");
    const unitFlagTarget = mkUnitId("U-FLAG");

    await repo.upsertUnit({
      unitId: unitActive,
      brand: brandKp.publicKey(),
      batchId,
      owner: ownerKp.publicKey(),
      status: "Active",
      activatedAt: nowSec - 100,
      warrantyExpiry: nowSec + 86_400,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });
    await repo.upsertUnit({
      unitId: unitMaxClaims,
      brand: brandKp.publicKey(),
      batchId,
      owner: ownerKp.publicKey(),
      status: "Active",
      activatedAt: nowSec - 100,
      warrantyExpiry: nowSec + 86_400,
      claimsUsed: 5,
      duplicateAttempts: 0,
      scanCount: 0,
    });
    await repo.upsertUnit({
      unitId: unitExpired,
      brand: brandKp.publicKey(),
      batchId,
      owner: ownerKp.publicKey(),
      status: "Active",
      activatedAt: nowSec - 10_000,
      warrantyExpiry: nowSec - 10,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });
    await repo.upsertUnit({
      unitId: unitFlagTarget,
      brand: brandKp.publicKey(),
      batchId,
      owner: ownerKp.publicKey(),
      status: "Active",
      activatedAt: nowSec - 100,
      warrantyExpiry: nowSec + 86_400,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });

    // Non-owner transfer offer -> 403
    const nonOwnerOffer = await app.request("/v1/transfer/offer", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${attackerToken}` },
      body: JSON.stringify({ unitId: unitActive }),
    });
    expect(nonOwnerOffer.status).toBe(403);

    // Non-owner claim -> 403
    const nonOwnerClaim = await app.request("/v1/claims", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${attackerToken}` },
      body: JSON.stringify({ unitId: unitActive, serviceCenter: scKp.publicKey() }),
    });
    expect(nonOwnerClaim.status).toBe(403);

    // Expired transfer code -> 410
    await repo.setTransferOffer({
      unitId: unitActive,
      codeHash: sha256("EXPIRED-CODE").toString("hex"),
      expiresAt: nowSec - 5,
    });
    const expiredRedeem = await app.request("/v1/transfer/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${attackerToken}` },
      body: JSON.stringify({ unitId: unitActive, code: "EXPIRED-CODE" }),
    });
    expect(expiredRedeem.status).toBe(410);
    expect(((await expiredRedeem.json()) as { error: string }).error).toBe("TransferOfferExpired");

    // ClaimLimitReached -> 409
    const maxClaimRes = await app.request("/v1/claims", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ unitId: unitMaxClaims, serviceCenter: scKp.publicKey() }),
    });
    expect(maxClaimRes.status).toBe(409);
    expect(((await maxClaimRes.json()) as { error: string }).error).toBe("ClaimLimitReached");

    // WarrantyExpired -> 409
    const expiredClaimRes = await app.request("/v1/claims", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ unitId: unitExpired, serviceCenter: scKp.publicKey() }),
    });
    expect(expiredClaimRes.status).toBe(409);
    expect(((await expiredClaimRes.json()) as { error: string }).error).toBe("WarrantyExpired");

    // Owner files valid claim #1 on unitActive
    const claimRes = await app.request("/v1/claims", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ unitId: unitActive, serviceCenter: scKp.publicKey() }),
    });
    expect(claimRes.status).toBe(201);

    // Revoke service center -> cannot resolve pending claim (403) or file new claim (403)
    await repo.setServiceCenter(brandKp.publicKey(), scKp.publicKey(), false);
    const revokedResolve = await app.request("/v1/claims/1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${scToken}` },
      body: JSON.stringify({
        unitId: unitActive,
        outcome: "Repaired",
        reportHash: "c".repeat(64),
      }),
    });
    expect(revokedResolve.status).toBe(403);
    expect(((await revokedResolve.json()) as { error: string }).error).toBe(
      "ServiceCenterNotAuthorized",
    );

    const revokedFile = await app.request("/v1/claims", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ unitId: unitActive, serviceCenter: scKp.publicKey() }),
    });
    expect(revokedFile.status).toBe(403);

    // Re-authorize and resolve with "Replaced" -> retires unit
    await repo.setServiceCenter(brandKp.publicKey(), scKp.publicKey(), true);
    const replacedResolve = await app.request("/v1/claims/1/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${scToken}` },
      body: JSON.stringify({
        unitId: unitActive,
        outcome: "Replaced",
        reportHash: "d".repeat(64),
      }),
    });
    expect(replacedResolve.status).toBe(200);
    expect((await repo.getUnit(unitActive))?.status).toBe("Retired");

    // Subsequent transfer on Retired unit -> 409 UnitRetired
    const retiredTransfer = await app.request("/v1/transfer/offer", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ unitId: unitActive }),
    });
    expect(retiredTransfer.status).toBe(409);
    expect(((await retiredTransfer.json()) as { error: string }).error).toBe("UnitRetired");

    // mode: "unit" recall -> non-brand caller gets 403, brand caller flags unit
    const nonBrandRecall = await app.request("/v1/brands/recall", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${attackerToken}` },
      body: JSON.stringify({ mode: "unit", unitId: unitFlagTarget, reason: "Counterfeit" }),
    });
    expect(nonBrandRecall.status).toBe(403);

    const brandRecall = await app.request("/v1/brands/recall", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${brandToken}` },
      body: JSON.stringify({ mode: "unit", unitId: unitFlagTarget, reason: "Tampered" }),
    });
    expect(brandRecall.status).toBe(200);
    expect((await repo.getUnit(unitFlagTarget))?.status).toBe("Flagged");
  });

  it("rejects oversized file uploads (413) and enforces 429 rate limiting", async () => {
    const userKp = Keypair.random();
    const repo = new InMemoryRepository();
    const config = {
      ...loadConfig({}),
      jwtSecret: "authz-test-jwt-secret-key-32bytes",
      batchEncryptionKey: "authz-test-enc-secret-key-32bytes",
    };
    const rateLimiter = new SlidingWindowRateLimiter(3, 60_000);
    const app = createApp({ config, repo, rateLimiter });

    const token = await authKeypair(app, userKp);

    // > 10MB upload -> 413
    const oversizedBase64 = Buffer.alloc(10 * 1024 * 1024 + 1, 0x41).toString("base64");
    const uploadRes = await app.request("/v1/files", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ contentBase64: oversizedBase64, mime: "application/octet-stream" }),
    });
    expect(uploadRes.status).toBe(413);

    // Rate limit 429 after 3 hits
    for (let i = 0; i < 3; i++) {
      const r = await app.request("/v1/brands/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ domain: `d${i}.example` }),
      });
      expect(r.status).toBe(201);
    }
    const limited = await app.request("/v1/brands/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ domain: "d4.example" }),
    });
    expect(limited.status).toBe(429);
  });
});
