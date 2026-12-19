import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import { MetricsRegistry } from "../src/services/metrics.js";
import { SorobanTransactionService } from "../src/services/soroban-tx.js";
import { LocalDiskObjectStorage, S3CompatibleObjectStorage } from "../src/services/storage.js";
import { TtlMaintenanceWorker } from "../src/services/ttl-worker.js";

describe("Hardening #254, #256, #257, #258", () => {
  it("coalesces concurrent TTL sweeps, tracks cooldown skips, and reports errors", async () => {
    const config = loadConfig({});
    const repo = new InMemoryRepository();
    const brandKp = Keypair.random();

    await repo.insertBatch(
      {
        brand: brandKp.publicKey(),
        batchId: "aa".repeat(32),
        merkleRoot: "bb".repeat(32),
        metadataUriHash: "cc".repeat(32),
        warrantyMonths: 12,
        unitCount: 1,
        recalled: false,
        recallReasonHash: null,
        createdAt: new Date().toISOString(),
      },
      [],
    );

    let callCount = 0;
    const sorobanTx = {
      relayContractCall: vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { txHash: "00".repeat(32), ledger: 100, status: "SUCCESS" as const };
        }
        throw new Error("RpcTimeout");
      }),
    } as unknown as SorobanTransactionService;

    let nowMs = 1_000_000;
    const metrics = new MetricsRegistry();
    const worker = new TtlMaintenanceWorker({
      config,
      repo,
      sorobanTx,
      minBumpIntervalMs: 60_000,
      rpcPaceDelayMs: 0,
      now: () => nowMs,
      metrics,
    });

    // Overlapping sweeps coalesce onto the same promise
    const [r1, r2] = await Promise.all([worker.runSweep(), worker.runSweep()]);
    expect(r1).toBe(r2);
    expect(r1.batchesBumped).toBe(1);
    expect(r1.skipped).toBe(0);
    expect(r1.errors).toBe(0);
    expect(r1.durationMs).toBeGreaterThanOrEqual(0);

    // Second sweep within cooldown skips the batch
    nowMs += 10_000;
    const r3 = await worker.runSweep();
    expect(r3.batchesBumped).toBe(0);
    expect(r3.skipped).toBe(1);

    // After cooldown expires, error is counted rather than silently dropped
    nowMs += 120_000;
    const r4 = await worker.runSweep();
    expect(r4.errors).toBe(1);
    expect(metrics.renderPrometheus()).toContain("veritag_ttl_errors_total 1");
  });

  it("exposes /health/ready, /metrics, and X-Request-Id propagation", async () => {
    const repo = new InMemoryRepository();
    const app = createApp({ repo });

    const liveRes = await app.request("/health");
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get("x-request-id")).toBeTruthy();

    const readyRes = await app.request("/health/ready", {
      headers: { "x-request-id": "req-trace-123" },
    });
    expect(readyRes.status).toBe(200);
    expect(readyRes.headers.get("x-request-id")).toBe("req-trace-123");

    const metricsRes = await app.request("/metrics");
    expect(metricsRes.status).toBe(200);
    const body = await metricsRes.text();
    expect(body).toContain("veritag_http_requests_total");
    expect(body).toContain("veritag_sponsor_stroops_spent_total");

    // Unhealthy DB returns 503 on /health/ready
    const brokenRepo = new InMemoryRepository();
    brokenRepo.ping = async () => false;
    const brokenApp = createApp({ repo: brokenRepo });
    const unreadyRes = await brokenApp.request("/health/ready");
    expect(unreadyRes.status).toBe(503);
  });

  it("signs S3 requests with SigV4, skips local fallback by default, and blocks path traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "veritag-storage-test-"));
    try {
      const local = new LocalDiskObjectStorage(dir, "veritag-files");
      await expect(local.get("../outside-secret")).rejects.toThrow("Invalid storage key path");

      const capturedHeaders: Record<string, string>[] = [];
      const s3 = new S3CompatibleObjectStorage({
        endpoint: "https://s3.example.com",
        bucket: "veritag-files",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        region: "us-east-1",
        localFallbackDir: dir,
        fetchImpl: async (_input, init) => {
          capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
          return new Response(null, { status: 200 });
        },
      });

      const stored = await s3.put(new Uint8Array([1, 2, 3, 4]), "application/octet-stream");
      expect(capturedHeaders[0]?.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=/);
      expect(capturedHeaders[0]?.["x-amz-date"]).toBeTruthy();
      expect(capturedHeaders[0]?.["x-amz-content-sha256"]).toBeTruthy();
      // Local disk fallback is opt-in (default false), so blob was not duplicated locally
      expect(await local.get(stored.storageKey)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("orders unconfirmed (ledger=0) and confirmed unit events by createdAt then ledger", async () => {
    const repo = new InMemoryRepository();
    const unitId = "11".repeat(32);

    await repo.appendEvent({
      id: "evt-1",
      unitId,
      brand: null,
      batchId: null,
      type: "unit_activated",
      data: {},
      ledger: 500000,
      txHash: "aa".repeat(32),
      finalized: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await repo.appendEvent({
      id: "evt-2",
      unitId,
      brand: null,
      batchId: null,
      type: "claim_filed",
      data: {},
      ledger: 0,
      txHash: "bb".repeat(32),
      finalized: false,
      createdAt: "2026-01-01T00:01:00.000Z",
    });

    const events = await repo.getUnitEvents(unitId);
    expect(events.map((e) => e.id)).toEqual(["evt-1", "evt-2"]);
  });
});
