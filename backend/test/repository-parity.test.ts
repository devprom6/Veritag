import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import {
  computeLeaf,
  computeSecretHash,
  computeSerialHash,
  computeUnitId,
} from "@veritag/sdk";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  InMemoryRepository,
  JsonFileRepository,
  PostgresRepository,
  type ProvenanceEdgeRecord,
  type UnitEventRecord,
  type UnitRecord,
} from "../src/db/repository.js";

function createMockPostgresPool() {
  const units = new Map<string, Record<string, unknown>>();
  const events = new Map<string, Record<string, unknown>>();
  const provenanceEdges = new Map<string, Record<string, unknown>>();
  const transfers: Array<Record<string, unknown>> = [];
  const scans: Array<{ unit_id: string; ip_hash: string; ua_hash: string }> = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  let txCount = 0;
  let rollbackCount = 0;
  let failNextUnitRecall = false;

  const runQuery = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized === "BEGIN") {
      txCount++;
      return { rows: [], rowCount: 0 };
    }
    if (normalized === "COMMIT") {
      return { rows: [], rowCount: 0 };
    }
    if (normalized === "ROLLBACK") {
      rollbackCount++;
      return { rows: [], rowCount: 0 };
    }

    if (normalized.startsWith("UPDATE batches SET recalled = TRUE")) {
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith("UPDATE units SET status = 'Recalled'")) {
      if (failNextUnitRecall) {
        failNextUnitRecall = false;
        throw new Error("SimulatedRecallError");
      }
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("INSERT INTO units")) {
      const unitId = String(params[0]);
      const existing = units.get(unitId);
      units.set(unitId, {
        unit_id: unitId,
        brand: params[1],
        batch_id: params[2],
        owner: params[3],
        status: params[4],
        activated_at: params[5],
        warranty_expiry: params[6],
        claims_used: params[7],
        duplicate_attempts: params[8],
        scan_count: existing ? existing.scan_count : params[9],
      });
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("SELECT * FROM units WHERE unit_id = $1")) {
      const row = units.get(String(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (normalized.startsWith("SELECT owner FROM units WHERE unit_id = $1")) {
      const row = units.get(String(params[0]));
      return { rows: row ? [{ owner: row.owner }] : [], rowCount: row ? 1 : 0 };
    }

    if (normalized.startsWith("WITH inserted AS")) {
      const unitId = String(params[0]);
      scans.push({
        unit_id: unitId,
        ip_hash: String(params[1]),
        ua_hash: String(params[2]),
      });
      const existing = units.get(unitId);
      if (existing) {
        const nextCount = Number(existing.scan_count ?? 0) + 1;
        existing.scan_count = nextCount;
        return { rows: [{ total: nextCount }], rowCount: 1 };
      }
      const total = scans.filter((s) => s.unit_id === unitId).length;
      return { rows: [{ total }], rowCount: 1 };
    }

    if (normalized.startsWith("INSERT INTO unit_events")) {
      const id = String(params[0]);
      events.set(id, { id, unit_id: params[1], type: params[4] });
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("INSERT INTO unit_provenance_edges")) {
      const id = String(params[0]);
      if (!provenanceEdges.has(id)) {
        provenanceEdges.set(id, {
          id,
          unit_id: String(params[1]),
          from_node: String(params[2]),
          to_node: String(params[3]),
          transition_type: normalized.includes("'UnitActivated'")
            ? "UnitActivated"
            : normalized.includes("'UnitTransferred'")
              ? "UnitTransferred"
              : "UnitRetired",
          tx_hash: String(params[4]),
          block_time: String(params[5]),
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("INSERT INTO unit_transfers")) {
      transfers.push({
        id: params[0],
        unit_id: params[1],
        from_account: params[2],
        to_account: params[3],
        ledger: params[4],
        tx_hash: params[5],
        created_at: params[6],
      });
      return { rows: [], rowCount: 1 };
    }

    if (normalized.includes("FROM unit_provenance_edges")) {
      const unitId = String(params[0]);
      const rows = [...provenanceEdges.values()]
        .filter((e) => e.unit_id === unitId)
        .sort(
          (a, b) =>
            String(a.block_time).localeCompare(String(b.block_time)) ||
            String(a.id).localeCompare(String(b.id)),
        );
      return { rows, rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const pool = {
    connect: async () => ({
      query: runQuery,
      release: () => {},
    }),
    query: runQuery,
    end: async () => {},
  } as unknown as pg.Pool;

  return {
    pool,
    queries,
    transfers,
    getTxCount: () => txCount,
    getRollbackCount: () => rollbackCount,
    setFailNextUnitRecall: (val: boolean) => {
      failNextUnitRecall = val;
    },
  };
}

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

describe("Repository parity (#246) & concurrency safety (#247)", () => {
  it("produces identical getProvenanceGraph() and scanCount across InMemory, JsonFile, and Postgres repositories", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "veritag-parity-"));
    const jsonPath = join(tmpDir, "db.json");
    const mockPg = createMockPostgresPool();

    try {
      const memRepo = new InMemoryRepository();
      const jsonRepo = new JsonFileRepository(jsonPath);
      const pgRepo = new PostgresRepository(mockPg.pool);

      const unitId = "a".repeat(64);
      const brand = "GBRAND" + "A".repeat(50);
      const alice = "GALICE" + "B".repeat(50);
      const bob = "GBOBBB" + "C".repeat(50);

      const unit: UnitRecord = {
        unitId,
        brand,
        batchId: "b".repeat(64),
        owner: alice,
        status: "Active",
        activatedAt: 1_700_000_000,
        warrantyExpiry: 1_800_000_000,
        claimsUsed: 0,
        duplicateAttempts: 0,
        scanCount: 0,
      };

      const events: UnitEventRecord[] = [
        {
          id: `act:${unitId}`,
          unitId,
          brand,
          batchId: "b".repeat(64),
          type: "unit_activated",
          data: { owner: alice },
          ledger: 100,
          txHash: "1".repeat(64),
          finalized: true,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: `xfer:${unitId}:1`,
          unitId,
          brand,
          batchId: "b".repeat(64),
          type: "unit_transferred",
          data: { from: alice, to: bob },
          ledger: 101,
          txHash: "2".repeat(64),
          finalized: true,
          createdAt: "2026-01-02T00:00:00.000Z",
        },
        {
          id: `resolve:${unitId}:1`,
          unitId,
          brand,
          batchId: "b".repeat(64),
          type: "claim_resolved",
          data: { claim_id: 1, outcome: "Replaced" },
          ledger: 102,
          txHash: "3".repeat(64),
          finalized: true,
          createdAt: "2026-01-03T00:00:00.000Z",
        },
      ];

      for (const repo of [memRepo, jsonRepo, pgRepo]) {
        await repo.upsertUnit(unit);
        await repo.recordScan(unitId, "ip1", "ua1");
        await repo.recordScan(unitId, "ip2", "ua2");
        await repo.upsertUnit({ ...unit, owner: bob });
        for (const ev of events) {
          await repo.appendEvent(ev);
        }
      }

      const memGraph = await memRepo.getProvenanceGraph(unitId);
      const jsonGraph = await jsonRepo.getProvenanceGraph(unitId);
      const pgGraph = await pgRepo.getProvenanceGraph(unitId);

      expect(jsonGraph).toEqual(memGraph);
      expect(pgGraph).toEqual(memGraph);
      expect(pgGraph.edges.map((e: ProvenanceEdgeRecord) => e.transitionType)).toEqual([
        "UnitActivated",
        "UnitTransferred",
        "UnitRetired",
      ]);

      // Verify unit_transfers populated in Postgres
      expect(mockPg.transfers).toHaveLength(1);
      expect(mockPg.transfers[0]?.from_account).toBe(alice);
      expect(mockPg.transfers[0]?.to_account).toBe(bob);

      // Verify scanCount parity
      expect((await memRepo.getUnit(unitId))?.scanCount).toBe(2);
      expect((await jsonRepo.getUnit(unitId))?.scanCount).toBe(2);
      expect((await pgRepo.getUnit(unitId))?.scanCount).toBe(2);

      // Verify JsonFileRepository persists provenanceEdges and scans across disk reload
      const reloadedJsonRepo = new JsonFileRepository(jsonPath);
      expect(await reloadedJsonRepo.getProvenanceGraph(unitId)).toEqual(memGraph);
      expect((await reloadedJsonRepo.getUnit(unitId))?.scanCount).toBe(2);
      expect(await reloadedJsonRepo.recordScan(unitId, "ip3", "ua3")).toBe(3);

      // Verify PostgresRepository.markBatchRecalled rolls back on failure
      mockPg.setFailNextUnitRecall(true);
      await expect(pgRepo.markBatchRecalled(brand, "b".repeat(64), "c".repeat(64))).rejects.toThrow(
        "SimulatedRecallError",
      );
      expect(mockPg.getRollbackCount()).toBe(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prevents concurrent duplicate activation, transfer redemption, claim creation, and claim resolution", async () => {
    const brandKp = Keypair.random();
    const scKp = Keypair.random();
    const aliceKp = Keypair.random();
    const bobKp = Keypair.random();
    const carolKp = Keypair.random();

    const config = {
      ...loadConfig({}),
      jwtSecret: "test-concurrency-secret",
    };
    const repo = new InMemoryRepository();
    const app = createApp({ config, repo });

    await repo.upsertBrand({
      address: brandKp.publicKey(),
      admin: brandKp.publicKey(),
      domain: "parity.example",
      verified: true,
      createdAt: new Date().toISOString(),
    });

    const brandToken = await authenticateKeypair(app, brandKp);
    const scToken = await authenticateKeypair(app, scKp);
    const aliceToken = await authenticateKeypair(app, aliceKp);
    const bobToken = await authenticateKeypair(app, bobKp);
    const carolToken = await authenticateKeypair(app, carolKp);

    await app.request("/v1/brands/service-centers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${brandToken}`,
      },
      body: JSON.stringify({ serviceCenter: scKp.publicKey(), authorized: true }),
    });

    // Create a 1-unit batch
    const batchRes = await app.request("/v1/brands/batches", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${brandToken}`,
      },
      body: JSON.stringify({
        batchCode: "CONC-LOT-1",
        warrantyMonths: 12,
        productMeta: { model: "ConcWatch" },
        serials: ["CONC-001"],
      }),
    });
    expect(batchRes.status).toBe(201);
    const { batch } = (await batchRes.json()) as { batch: { batchId: string } };

    const exportRes = await app.request(`/v1/brands/batches/${batch.batchId}/export`, {
      headers: { Authorization: `Bearer ${brandToken}` },
    });
    const exportData = (await exportRes.json()) as {
      units: Array<{ unitId: string; serial: string; secret: string; proof: string[] }>;
    };
    const unit = exportData.units[0]!;

    // Verify unitId calculation matches
    const expectedUnitId = computeUnitId(
      brandKp.publicKey(),
      Buffer.from(batch.batchId, "hex"),
      computeSerialHash(unit.serial),
    ).toString("hex");
    expect(unit.unitId).toBe(expectedUnitId);
    expect(computeLeaf(computeSerialHash(unit.serial), computeSecretHash(unit.secret))).toBeDefined();

    // 1. Concurrent duplicate activate
    const [act1, act2] = await Promise.all([
      app.request("/v1/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          brand: brandKp.publicKey(),
          batchId: batch.batchId,
          serial: unit.serial,
          secret: unit.secret,
          firstOwner: aliceKp.publicKey(),
          proof: unit.proof,
        }),
      }),
      app.request("/v1/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          brand: brandKp.publicKey(),
          batchId: batch.batchId,
          serial: unit.serial,
          secret: unit.secret,
          firstOwner: aliceKp.publicKey(),
          proof: unit.proof,
        }),
      }),
    ]);
    const actStatuses = [act1.status, act2.status].sort((a, b) => a - b);
    expect(actStatuses).toEqual([201, 409]);

    // 2. Concurrent duplicate transfer redeem
    const offerRes = await app.request("/v1/transfer/offer", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({ unitId: unit.unitId, ttlSeconds: 3600 }),
    });
    expect(offerRes.status).toBe(200);
    const { transferCode } = (await offerRes.json()) as { transferCode: string };

    const [red1, red2] = await Promise.all([
      app.request("/v1/transfer/redeem", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobToken}`,
        },
        body: JSON.stringify({ unitId: unit.unitId, code: transferCode }),
      }),
      app.request("/v1/transfer/redeem", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${carolToken}`,
        },
        body: JSON.stringify({ unitId: unit.unitId, code: transferCode }),
      }),
    ]);
    const redStatuses = [red1.status, red2.status].sort((a, b) => a - b);
    expect(redStatuses).toEqual([200, 404]);

    const currentUnit = await repo.getUnit(unit.unitId);
    const ownerToken = currentUnit?.owner === bobKp.publicKey() ? bobToken : carolToken;

    // 3. Concurrent claim creation (both get distinct sequential claimIds 1 and 2)
    const [clm1, clm2] = await Promise.all([
      app.request("/v1/claims", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({ unitId: unit.unitId, serviceCenter: scKp.publicKey() }),
      }),
      app.request("/v1/claims", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({ unitId: unit.unitId, serviceCenter: scKp.publicKey() }),
      }),
    ]);
    expect(clm1.status).toBe(201);
    expect(clm2.status).toBe(201);
    const claimBody1 = (await clm1.json()) as { claimId: number };
    const claimBody2 = (await clm2.json()) as { claimId: number };
    expect([claimBody1.claimId, claimBody2.claimId].sort((a, b) => a - b)).toEqual([1, 2]);

    // 4. Concurrent duplicate claim resolution
    const [res1, res2] = await Promise.all([
      app.request("/v1/claims/1/resolve", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${scToken}`,
        },
        body: JSON.stringify({
          unitId: unit.unitId,
          outcome: "Repaired",
          reportHash: "d".repeat(64),
        }),
      }),
      app.request("/v1/claims/1/resolve", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${scToken}`,
        },
        body: JSON.stringify({
          unitId: unit.unitId,
          outcome: "Repaired",
          reportHash: "d".repeat(64),
        }),
      }),
    ]);
    const resStatuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(resStatuses).toEqual([200, 409]);
  });
});
