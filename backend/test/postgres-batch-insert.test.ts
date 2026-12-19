import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  type BatchRecord,
  type BatchUnitProvisionRecord,
  PostgresRepository,
} from "../src/db/repository.js";

describe("PostgresRepository.insertBatch bulk insert (#250)", () => {
  it("issues <= 5 SQL statements for a 2,000-unit batch instead of 2,001", async () => {
    const executedQueries: Array<{ sql: string; params?: unknown[] }> = [];
    const mockClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        executedQueries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const mockPool = {
      connect: vi.fn(async () => mockClient),
    } as unknown as pg.Pool;

    const repo = new PostgresRepository(mockPool);

    const batch: BatchRecord = {
      brand: "GBRANDTEST0000000000000000000000000000000000000000000001",
      batchId: "BATCH-2000",
      merkleRoot: "a".repeat(64),
      warrantyMonths: 24,
      productMetaHash: "b".repeat(64),
      unitCount: 2000,
      recalled: false,
      recallReasonHash: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const units: BatchUnitProvisionRecord[] = Array.from({ length: 2000 }, (_, i) => ({
      unitId: `unit-${i}`,
      brand: batch.brand,
      batchId: batch.batchId,
      serial: `SER-${i}`,
      serialHash: `sh-${i}`,
      secretHash: `kh-${i}`,
      encryptedSecret: `enc-${i}`,
      proof: [`p-${i}`],
    }));

    await repo.insertBatch(batch, units);

    expect(executedQueries.length).toBeLessThanOrEqual(5);
    const insertStatements = executedQueries.filter((q) =>
      q.sql.trim().toUpperCase().startsWith("INSERT"),
    );
    expect(insertStatements.length).toBeLessThanOrEqual(3);

    const unitInsertStatements = insertStatements.filter((q) =>
      q.sql.includes("INSERT INTO batch_units"),
    );
    const totalInsertedUnits = unitInsertStatements.reduce((acc, q) => {
      const unitIds = q.params?.[0] as string[] | undefined;
      return acc + (unitIds?.length ?? 0);
    }, 0);
    expect(totalInsertedUnits).toBe(2000);
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });
});
