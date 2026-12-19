import { randomUUID } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { sha256 } from "@veritag/sdk";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureLedgerPartitions,
  runDatabaseMigrations,
  runVacuumAnalyze,
} from "../src/db/migrate.js";
import { PostgresRepository } from "../src/db/repository.js";
import { buildProductionBatch } from "../src/services/merkle.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
const describePg = testDatabaseUrl ? describe : describe.skip;

describePg("PostgresRepository & migrate.ts integration", () => {
  let pool: pg.Pool;
  let repo: PostgresRepository;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: testDatabaseUrl });
    repo = new PostgresRepository(pool);
  });

  afterAll(async () => {
    await repo.close();
  });

  it("runs idempotent migrations, creates ledger partitions, and executes VACUUM ANALYZE", async () => {
    const first = await runDatabaseMigrations(pool);
    expect(first.version).toBe("001_initial_schema");
    expect(first.checksum).toMatch(/^[0-9a-f]{64}$/);

    const second = await runDatabaseMigrations(pool);
    expect(second.applied).toBe(false);
    expect(second.checksum).toBe(first.checksum);

    const partitions = await ensureLedgerPartitions(pool, 250_000, 1);
    expect(partitions).toContain("raw_events_p200000");
    expect(partitions).toContain("unit_transfers_p200000");
    expect(partitions).toContain("raw_events_p300000");
    expect(partitions).toContain("unit_transfers_p300000");

    // Verify partitioned table inserts into newly created partition
    const rawId = `raw-${randomUUID()}`;
    await pool.query(
      `INSERT INTO raw_events (id, contract_id, type, data, ledger, tx_hash, finalized)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
       ON CONFLICT (id, ledger) DO UPDATE SET finalized = EXCLUDED.finalized`,
      [rawId, "C123", "test_event", JSON.stringify({ ok: true }), 250_001, "tx-1", true],
    );

    const xferId = `xfer-${randomUUID()}`;
    await pool.query(
      `INSERT INTO unit_transfers (id, unit_id, from_account, to_account, ledger, tx_hash)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [xferId, "u".repeat(64), "GFROM", "GTO", 250_001, "tx-2"],
    );

    await runVacuumAnalyze(pool);
  });

  it("exercises full lifecycle across all PostgresRepository methods", async () => {
    await repo.ensureSchema();

    const suffix = randomUUID().slice(0, 8);
    const brandAddr = Keypair.random().publicKey();
    const scAddr = Keypair.random().publicKey();
    const owner1 = Keypair.random().publicKey();
    const owner2 = Keypair.random().publicKey();

    // Brand & Service Center
    await repo.upsertBrand({
      address: brandAddr,
      admin: brandAddr,
      domain: `pg-${suffix}.example`,
      verified: true,
      createdAt: new Date().toISOString(),
    });
    const fetchedBrand = await repo.getBrand(brandAddr);
    expect(fetchedBrand?.domain).toBe(`pg-${suffix}.example`);
    expect(fetchedBrand?.verified).toBe(true);

    await repo.setServiceCenter(brandAddr, scAddr, true);
    expect(await repo.isServiceCenter(brandAddr, scAddr)).toBe(true);
    expect(await repo.listBrandServiceCenters(brandAddr)).toContain(scAddr);

    // Batch & BatchUnits
    const built = buildProductionBatch({
      brand: brandAddr,
      batchCode: `PG-LOT-${suffix}`,
      warrantyMonths: 24,
      productMeta: { model: "PG-Test" },
      serials: [`SN-A-${suffix}`, `SN-B-${suffix}`],
      encryptionKeySecret: "pg-integration-enc-key-32-bytes!",
    });
    await repo.insertBatch(built.batch, built.units);

    // Duplicate insertBatch must fail and rollback
    await expect(repo.insertBatch(built.batch, built.units)).rejects.toThrow();

    const fetchedBatch = await repo.getBatch(brandAddr, built.batch.batchId);
    expect(fetchedBatch?.unitCount).toBe(2);
    expect((await repo.listBrandBatches(brandAddr)).length).toBeGreaterThanOrEqual(1);
    expect((await repo.listAllBatches()).length).toBeGreaterThanOrEqual(1);

    const batchUnits = await repo.getBatchUnits(brandAddr, built.batch.batchId);
    expect(batchUnits).toHaveLength(2);
    const firstUnitProv = batchUnits[0]!;
    const bySerial = await repo.getBatchUnitBySerialHash(
      brandAddr,
      built.batch.batchId,
      firstUnitProv.serialHash,
    );
    expect(bySerial?.unitId).toBe(firstUnitProv.unitId);

    await repo.purgeBatchSecrets(brandAddr, built.batch.batchId);
    const purged = await repo.getBatchUnitBySerialHash(
      brandAddr,
      built.batch.batchId,
      firstUnitProv.serialHash,
    );
    expect(purged?.encryptedSecret).toBeNull();
    expect(purged?.exportedAt).not.toBeNull();

    // Units & Scans
    const nowSec = Math.floor(Date.now() / 1000);
    await repo.upsertUnit({
      unitId: firstUnitProv.unitId,
      brand: brandAddr,
      batchId: built.batch.batchId,
      owner: owner1,
      status: "Active",
      activatedAt: nowSec,
      warrantyExpiry: nowSec + 86_400,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });
    const fetchedUnit = await repo.getUnit(firstUnitProv.unitId);
    expect(fetchedUnit?.owner).toBe(owner1);
    expect((await repo.listOwnerUnits(owner1)).map((u) => u.unitId)).toContain(firstUnitProv.unitId);
    expect((await repo.listAllUnits()).map((u) => u.unitId)).toContain(firstUnitProv.unitId);

    const scanTotal = await repo.recordScan(
      firstUnitProv.unitId,
      sha256("127.0.0.1").toString("hex"),
      sha256("vitest").toString("hex"),
    );
    expect(scanTotal).toBeGreaterThanOrEqual(1);
    expect((await repo.getUnit(firstUnitProv.unitId))?.scanCount).toBeGreaterThanOrEqual(1);

    // Events (including ON CONFLICT DO UPDATE finalized)
    const eventId = `ev-${randomUUID()}`;
    await repo.appendEvent({
      id: eventId,
      unitId: firstUnitProv.unitId,
      brand: brandAddr,
      batchId: built.batch.batchId,
      type: "unit_activated",
      data: { owner: owner1 },
      ledger: 100,
      txHash: "tx-act",
      finalized: false,
      createdAt: new Date().toISOString(),
    });
    await repo.appendEvent({
      id: eventId,
      unitId: firstUnitProv.unitId,
      brand: brandAddr,
      batchId: built.batch.batchId,
      type: "unit_activated",
      data: { owner: owner1 },
      ledger: 100,
      txHash: "tx-act",
      finalized: true,
      createdAt: new Date().toISOString(),
    });
    const events = await repo.getUnitEvents(firstUnitProv.unitId);
    expect(events.find((e) => e.id === eventId)?.finalized).toBe(true);

    // Transfer offers
    await repo.setTransferOffer({
      unitId: firstUnitProv.unitId,
      codeHash: sha256("CODE123").toString("hex"),
      expiresAt: nowSec + 600,
    });
    expect((await repo.getTransferOffer(firstUnitProv.unitId))?.codeHash).toBe(
      sha256("CODE123").toString("hex"),
    );
    await repo.deleteTransferOffer(firstUnitProv.unitId);
    expect(await repo.getTransferOffer(firstUnitProv.unitId)).toBeNull();

    // Claims
    await repo.upsertClaim({
      unitId: firstUnitProv.unitId,
      claimId: 1,
      serviceCenter: scAddr,
      outcome: "Pending",
      reportHash: "0".repeat(64),
      filedAt: nowSec,
      resolvedAt: null,
    });
    await repo.upsertClaim({
      unitId: firstUnitProv.unitId,
      claimId: 1,
      serviceCenter: scAddr,
      outcome: "Repaired",
      reportHash: "f".repeat(64),
      filedAt: nowSec,
      resolvedAt: nowSec + 10,
    });
    expect((await repo.getClaim(firstUnitProv.unitId, 1))?.outcome).toBe("Repaired");
    expect(await repo.listUnitClaims(firstUnitProv.unitId)).toHaveLength(1);
    expect((await repo.listServiceCenterClaims(scAddr)).length).toBeGreaterThanOrEqual(1);

    // Files
    const fileHash = sha256(`file-${suffix}`).toString("hex");
    await repo.saveFileMetadata({
      hash: fileHash,
      uploader: owner1,
      mime: "application/pdf",
      size: 128,
      storageKey: `bucket/${fileHash}`,
      createdAt: new Date().toISOString(),
    });
    expect((await repo.getFileMetadata(fileHash))?.mime).toBe("application/pdf");

    // Passkey Wallets
    const credId = `cred-${suffix}`;
    const walletAddr = `C${"A".repeat(55)}`;
    await repo.upsertPasskeyWallet({
      credentialId: credId,
      walletAddress: walletAddr,
      publicKeyHex: "04" + "ab".repeat(64),
      saltHex: "cd".repeat(32),
      recoveryAddress: owner2,
      deployed: true,
      createdAt: new Date().toISOString(),
    });
    expect((await repo.getPasskeyWallet(credId))?.walletAddress).toBe(walletAddr);
    expect((await repo.getPasskeyWalletByAddress(walletAddr))?.credentialId).toBe(credId);

    // Provenance Graph
    await pool.query(
      `INSERT INTO unit_provenance_edges (id, unit_id, from_node, to_node, transition_type, tx_hash, block_time)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [`edge-${randomUUID()}`, firstUnitProv.unitId, brandAddr, owner1, "activate", "tx-prov"],
    );
    const graph = await repo.getProvenanceGraph(firstUnitProv.unitId);
    expect(graph.edges).toHaveLength(1);
    expect(graph.nodes.map((n) => n.id)).toContain(owner1);

    // NFC Tags & atomic counter progression
    const tagUid = `04${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await repo.upsertNfcTag({
      tagUid,
      unitId: firstUnitProv.unitId,
      brand: brandAddr,
      encryptedAesKey: "enc-key-payload",
      lastCounter: 0,
      updatedAt: new Date().toISOString(),
    });
    expect((await repo.getNfcTag(tagUid))?.lastCounter).toBe(0);
    expect((await repo.advanceNfcCounter(tagUid, 5)).updated).toBe(true);
    expect((await repo.advanceNfcCounter(tagUid, 5)).updated).toBe(false);
    expect((await repo.listNfcTags()).some((t) => t.tagUid === tagUid)).toBe(true);

    // Partner API Keys
    const keyHash = sha256(`partner-${suffix}`).toString("hex");
    await repo.upsertApiKey({
      id: `key-${suffix}`,
      keyHash,
      partnerName: "PG Partner",
      rateLimitPerMin: 250,
      active: true,
      createdAt: new Date().toISOString(),
    });
    expect((await repo.getApiKeyByHash(keyHash))?.partnerName).toBe("PG Partner");

    // Batch recall updates batch + active units
    await repo.markBatchRecalled(brandAddr, built.batch.batchId, "e".repeat(64));
    expect((await repo.getBatch(brandAddr, built.batch.batchId))?.recalled).toBe(true);
    expect((await repo.getUnit(firstUnitProv.unitId))?.status).toBe("Recalled");
  });
});
