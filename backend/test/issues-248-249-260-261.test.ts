import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { getMigrationStatus, runDatabaseMigrations } from "../src/db/migrate.js";
import { InMemoryRepository, MAX_PAGE_LIMIT } from "../src/db/repository.js";
import { escapeCsv, toCsvExport } from "../src/services/qr.js";

async function authenticateKeypair(
  app: ReturnType<typeof createApp>,
  kp: Keypair,
): Promise<string> {
  const chRes = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: kp.publicKey() }),
  });
  expect(chRes.status).toBe(200);
  const challenge = (await chRes.json()) as { nonce: string; message: string };
  const signature = Buffer.from(kp.sign(Buffer.from(challenge.message, "utf8"))).toString("hex");
  const verRes = await app.request("/v1/auth/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: challenge.nonce, signature }),
  });
  expect(verRes.status).toBe(200);
  const { token } = (await verRes.json()) as { token: string };
  return token;
}

async function setupVerifiedBrand(
  app: ReturnType<typeof createApp>,
  adminKp: Keypair,
  brandKp: Keypair,
): Promise<string> {
  const adminToken = await authenticateKeypair(app, adminKp);
  const brandToken = await authenticateKeypair(app, brandKp);

  await app.request("/v1/brands/register", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${brandToken}`,
    },
    body: JSON.stringify({ domain: "acme.example" }),
  });

  await app.request(`/v1/admin/brands/${brandKp.publicKey()}/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ verified: true }),
  });

  return brandToken;
}

describe("Multi-file versioned migrations (#248)", () => {
  it("applies ordered migrations, detects checksum drift, and reports status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "veritag-mig-"));
    try {
      writeFileSync(join(dir, "001_init.sql"), "CREATE TABLE t1 (id INT);", "utf8");
      writeFileSync(join(dir, "002_alter.sql"), "ALTER TABLE t1 ADD COLUMN name TEXT;", "utf8");

      const applied = new Map<string, { checksum: string; applied_at: string }>();
      const mockPool = {
        connect: async () => ({
          query: async (sql: string, params: unknown[] = []) => {
            if (sql.includes("SELECT checksum FROM schema_migrations")) {
              const row = applied.get(String(params[0]));
              return { rows: row ? [{ checksum: row.checksum }] : [] };
            }
            if (sql.includes("INSERT INTO schema_migrations")) {
              applied.set(String(params[0]), {
                checksum: String(params[1]),
                applied_at: new Date().toISOString(),
              });
            }
            return { rows: [] };
          },
          release: () => {},
        }),
        query: async (sql: string) => {
          if (sql.includes("FROM schema_migrations")) {
            return {
              rows: [...applied.entries()].map(([version, v]) => ({
                version,
                checksum: v.checksum,
                applied_at: v.applied_at,
              })),
            };
          }
          return { rows: [] };
        },
        end: async () => {},
      } as unknown as pg.Pool;

      const beforeStatus = await getMigrationStatus(mockPool, dir);
      expect(beforeStatus.map((s) => s.status)).toEqual(["pending", "pending"]);

      const first = await runDatabaseMigrations(mockPool, dir);
      expect(first.applied).toBe(true);
      expect(first.version).toBe("002_alter");
      expect(first.migrations?.map((m) => [m.version, m.applied])).toEqual([
        ["001_init", true],
        ["002_alter", true],
      ]);

      const second = await runDatabaseMigrations(mockPool, dir);
      expect(second.applied).toBe(false);

      const afterStatus = await getMigrationStatus(mockPool, dir);
      expect(afterStatus.map((s) => s.status)).toEqual(["applied", "applied"]);

      // Mutate an already-applied migration -> checksum drift
      writeFileSync(join(dir, "001_init.sql"), "CREATE TABLE t1 (id BIGINT);", "utf8");
      await expect(runDatabaseMigrations(mockPool, dir)).rejects.toThrow(/checksum drift/i);

      const driftStatus = await getMigrationStatus(mockPool, dir);
      expect(driftStatus[0]?.status).toBe("drifted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Pagination and filtering (#249)", () => {
  it("clamps max limit and paginates + filters batches, owner units, and claims", async () => {
    const adminKp = Keypair.random();
    const brandKp = Keypair.random();
    const ownerKp = Keypair.random();
    const scKp = Keypair.random();

    const config = {
      ...loadConfig({}),
      registryAdminSecret: adminKp.secret(),
      jwtSecret: "test-jwt-secret-key",
    };
    const repo = new InMemoryRepository();
    const app = createApp({ config, repo });

    const brandToken = await setupVerifiedBrand(app, adminKp, brandKp);
    const ownerToken = await authenticateKeypair(app, ownerKp);
    const scToken = await authenticateKeypair(app, scKp);

    // Create 3 batches, recall 1
    for (let i = 0; i < 3; i++) {
      await repo.insertBatch(
        {
          brand: brandKp.publicKey(),
          batchId: `${i}`.repeat(64),
          merkleRoot: "ab".repeat(32),
          warrantyMonths: 12,
          productMetaHash: "cd".repeat(32),
          unitCount: 1,
          recalled: i === 2,
          recallReasonHash: i === 2 ? "ef".repeat(32) : null,
          createdAt: new Date().toISOString(),
        },
        [],
      );
    }

    const page1 = await app.request("/v1/brands/batches?limit=2&offset=0", {
      headers: { Authorization: `Bearer ${brandToken}` },
    });
    expect(page1.status).toBe(200);
    const body1 = (await page1.json()) as {
      batches: unknown[];
      total: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(body1.batches.length).toBe(2);
    expect(body1.total).toBe(3);
    expect(body1.hasMore).toBe(true);
    expect(body1.nextCursor).toBeTruthy();

    const page2 = await app.request(
      `/v1/brands/batches?limit=2&cursor=${encodeURIComponent(body1.nextCursor!)}`,
      { headers: { Authorization: `Bearer ${brandToken}` } },
    );
    const body2 = (await page2.json()) as { batches: unknown[]; hasMore: boolean };
    expect(body2.batches.length).toBe(1);
    expect(body2.hasMore).toBe(false);

    const recalledOnly = await app.request("/v1/brands/batches?recalled=true", {
      headers: { Authorization: `Bearer ${brandToken}` },
    });
    const recalledBody = (await recalledOnly.json()) as { total: number };
    expect(recalledBody.total).toBe(1);

    // Enforce MAX_PAGE_LIMIT
    const clamped = await repo.listBrandBatches(brandKp.publicKey(), { limit: 999 });
    expect(clamped.limit).toBe(MAX_PAGE_LIMIT);

    // Owner units filter
    await repo.upsertUnit({
      unitId: "11".repeat(32),
      brand: brandKp.publicKey(),
      batchId: "0".repeat(64),
      owner: ownerKp.publicKey(),
      status: "Active",
      activatedAt: 1000,
      warrantyExpiry: 2000,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });
    await repo.upsertUnit({
      unitId: "22".repeat(32),
      brand: brandKp.publicKey(),
      batchId: "0".repeat(64),
      owner: ownerKp.publicKey(),
      status: "Flagged",
      activatedAt: 1001,
      warrantyExpiry: 2000,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });

    const flaggedRes = await app.request(
      `/v1/owners/${ownerKp.publicKey()}/units?status=Flagged`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    );
    expect(flaggedRes.status).toBe(200);
    const flaggedBody = (await flaggedRes.json()) as { units: Array<{ unitId: string }> };
    expect(flaggedBody.units.map((u) => u.unitId)).toEqual(["22".repeat(32)]);

    const invalidStatusRes = await app.request(
      `/v1/owners/${ownerKp.publicKey()}/units?status=Bogus`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    );
    expect(invalidStatusRes.status).toBe(400);

    // Service center claims filter
    await repo.upsertClaim({
      unitId: "11".repeat(32),
      claimId: 1,
      serviceCenter: scKp.publicKey(),
      outcome: "Pending",
      reportHash: "",
      filedAt: 1000,
      resolvedAt: null,
    });
    await repo.upsertClaim({
      unitId: "22".repeat(32),
      claimId: 1,
      serviceCenter: scKp.publicKey(),
      outcome: "Approved",
      reportHash: "aa".repeat(32),
      filedAt: 1001,
      resolvedAt: 1002,
    });

    const claimsRes = await app.request(
      `/v1/service-centers/${scKp.publicKey()}/claims?outcome=Approved`,
      { headers: { Authorization: `Bearer ${scToken}` } },
    );
    expect(claimsRes.status).toBe(200);
    const claimsBody = (await claimsRes.json()) as { claims: Array<{ outcome: string }> };
    expect(claimsBody.claims.length).toBe(1);
    expect(claimsBody.claims[0]?.outcome).toBe("Approved");
  });
});

describe("CSV streaming, formula injection & explicit purge (#261)", () => {
  it("neutralizes formula injection characters in escapeCsv and toCsvExport", () => {
    expect(escapeCsv("=CMD('calc')")).toBe("'=CMD('calc')");
    expect(escapeCsv("+1+1")).toBe("'+1+1");
    expect(escapeCsv("-100")).toBe("'-100");
    expect(escapeCsv("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(escapeCsv("\tTAB")).toBe("'\tTAB");
    expect(escapeCsv("\rCR")).toBe("\"'\\rCR\"".replace("\\r", "\r"));

    const csv = toCsvExport([
      {
        unitId: "u1",
        serial: "=HYPERLINK(\"http://evil\")",
        scratchSecret: "sec1",
        qrUrl: "https://veritag.example/v/1",
        serialHash: "sh1",
        proof: [],
      },
    ]);
    expect(csv).toContain("\"'=HYPERLINK(\"\"http://evil\"\")\"");
  });

  it("streams >500 units in CSV export and purges secrets via explicit endpoint", async () => {
    const adminKp = Keypair.random();
    const brandKp = Keypair.random();
    const config = {
      ...loadConfig({}),
      registryAdminSecret: adminKp.secret(),
      jwtSecret: "test-jwt-secret-key",
    };
    const repo = new InMemoryRepository();
    const app = createApp({ config, repo });
    const brandToken = await setupVerifiedBrand(app, adminKp, brandKp);

    const serials = Array.from({ length: 600 }, (_, i) => (i === 0 ? "=SN000" : `SN${i}`));
    const createRes = await app.request("/v1/brands/batches", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${brandToken}`,
      },
      body: JSON.stringify({
        batchCode: "BIG-STREAM-BATCH",
        warrantyMonths: 12,
        productMeta: { model: "StreamTest" },
        serials,
      }),
    });
    expect(createRes.status).toBe(201);
    const { batch } = (await createRes.json()) as { batch: { batchId: string } };

    const csvRes = await app.request(
      `/v1/brands/batches/${batch.batchId}/export?format=csv`,
      { headers: { Authorization: `Bearer ${brandToken}` } },
    );
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    const lines = csvText.trim().split("\n");
    expect(lines.length).toBe(601); // header + 600 rows
    expect(lines[1]).toContain("'=SN000");

    // Explicit purge endpoint
    const purgeRes = await app.request(
      `/v1/brands/batches/${batch.batchId}/purge-secrets`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${brandToken}` },
      },
    );
    expect(purgeRes.status).toBe(200);
    expect(await purgeRes.json()).toEqual({ batchId: batch.batchId, secretsPurged: true });

    // Subsequent export returns 410 SecretsAlreadyPurged
    const afterPurge = await app.request(
      `/v1/brands/batches/${batch.batchId}/export?format=csv`,
      { headers: { Authorization: `Bearer ${brandToken}` } },
    );
    expect(afterPurge.status).toBe(410);
  });
});

describe("Unit provenance graph & brand analytics (#260)", () => {
  it("exposes provenance graph with anonymized owners for public callers and aggregates brand analytics", async () => {
    const adminKp = Keypair.random();
    const brandKp = Keypair.random();
    const aliceKp = Keypair.random();
    const bobKp = Keypair.random();
    const scKp = Keypair.random();

    const config = {
      ...loadConfig({}),
      registryAdminSecret: adminKp.secret(),
      jwtSecret: "test-jwt-secret-key",
    };
    const repo = new InMemoryRepository();
    const app = createApp({ config, repo });
    const brandToken = await setupVerifiedBrand(app, adminKp, brandKp);
    const aliceToken = await authenticateKeypair(app, aliceKp);

    const missingProv = await app.request(`/v1/units/${"00".repeat(32)}/provenance`);
    expect(missingProv.status).toBe(404);

    const batchId = "aa".repeat(32);
    const unitId = "bb".repeat(32);
    await repo.insertBatch(
      {
        brand: brandKp.publicKey(),
        batchId,
        merkleRoot: "cc".repeat(32),
        warrantyMonths: 12,
        productMetaHash: "dd".repeat(32),
        unitCount: 10,
        recalled: false,
        recallReasonHash: null,
        createdAt: new Date().toISOString(),
      },
      [],
    );

    await repo.upsertUnit({
      unitId,
      brand: brandKp.publicKey(),
      batchId,
      owner: bobKp.publicKey(),
      status: "Flagged",
      activatedAt: 1000,
      warrantyExpiry: 2000,
      claimsUsed: 1,
      duplicateAttempts: 3,
      scanCount: 55,
    });
    for (let i = 0; i < 55; i++) {
      await repo.recordScan(unitId, "ip", "ua");
    }

    await repo.appendEvent({
      id: "ev1",
      unitId,
      brand: brandKp.publicKey(),
      batchId,
      type: "unit_activated",
      data: { brand: brandKp.publicKey(), owner: aliceKp.publicKey() },
      ledger: 1,
      txHash: "tx1",
      finalized: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await repo.appendEvent({
      id: "ev2",
      unitId,
      brand: brandKp.publicKey(),
      batchId,
      type: "unit_transferred",
      data: { from: aliceKp.publicKey(), to: bobKp.publicKey() },
      ledger: 2,
      txHash: "tx2",
      finalized: true,
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    await repo.upsertClaim({
      unitId,
      claimId: 1,
      serviceCenter: scKp.publicKey(),
      outcome: "Pending",
      reportHash: "",
      filedAt: 1500,
      resolvedAt: null,
    });

    // Public caller receives anonymized owner addresses
    const pubProvRes = await app.request(`/v1/units/${unitId}/provenance`);
    expect(pubProvRes.status).toBe(200);
    const pubProv = (await pubProvRes.json()) as {
      unitId: string;
      nodes: Array<{ id: string; label: string }>;
      edges: Array<{ fromNode: string; toNode: string }>;
    };
    expect(pubProv.unitId).toBe(unitId);
    expect(pubProv.edges.length).toBe(2);
    expect(pubProv.edges[0]?.fromNode).toBe(brandKp.publicKey());
    expect(pubProv.edges[0]?.toNode).not.toBe(aliceKp.publicKey());
    expect(pubProv.edges[0]?.toNode).toContain("...");
    expect(pubProv.edges[1]?.toNode).not.toBe(bobKp.publicKey());

    // Brand caller receives full un-anonymized addresses
    const brandProvRes = await app.request(`/v1/units/${unitId}/provenance`, {
      headers: { Authorization: `Bearer ${brandToken}` },
    });
    expect(brandProvRes.status).toBe(200);
    const brandProv = (await brandProvRes.json()) as {
      edges: Array<{ fromNode: string; toNode: string }>;
    };
    expect(brandProv.edges[0]?.toNode).toBe(aliceKp.publicKey());
    expect(brandProv.edges[1]?.toNode).toBe(bobKp.publicKey());

    // Unrelated authenticated caller (Alice is no longer owner) gets anonymized
    const aliceProvRes = await app.request(`/v1/units/${unitId}/provenance`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    const aliceProv = (await aliceProvRes.json()) as {
      edges: Array<{ toNode: string }>;
    };
    expect(aliceProv.edges[1]?.toNode).toContain("...");

    // Brand analytics
    const analyticsRes = await app.request("/v1/brands/analytics", {
      headers: { Authorization: `Bearer ${brandToken}` },
    });
    expect(analyticsRes.status).toBe(200);
    const analytics = (await analyticsRes.json()) as {
      brand: string;
      batches: Array<{
        batchId: string;
        totalUnits: number;
        activatedUnits: number;
        recalledUnits: number;
        flaggedUnits: number;
        duplicateAttempts: number;
        suspiciousScanUnits: number;
        claimsFiled: number;
      }>;
      totals: {
        totalUnits: number;
        activatedUnits: number;
        flaggedUnits: number;
        duplicateAttempts: number;
        suspiciousScanUnits: number;
        claimsFiled: number;
      };
    };
    expect(analytics.brand).toBe(brandKp.publicKey());
    expect(analytics.batches[0]).toEqual({
      batchId,
      totalUnits: 10,
      activatedUnits: 1,
      recalledUnits: 0,
      flaggedUnits: 1,
      duplicateAttempts: 3,
      suspiciousScanUnits: 1,
      claimsFiled: 1,
    });
    expect(analytics.totals.suspiciousScanUnits).toBe(1);
    expect(analytics.totals.claimsFiled).toBe(1);
  });
});
