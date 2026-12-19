import { createHmac } from "node:crypto";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { sha256 } from "@veritag/sdk";
import type pg from "pg";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { AlertService } from "../src/alerts.js";
import { decodeRegistryEvent, type RawSorobanEvent } from "../src/decoder.js";
import {
  abortableSleep,
  createHealthServer,
  parseCliArgs,
  runIndexerLoop,
  shutdown,
} from "../src/index.js";
import { IndexerPoller, type SorobanEventsProvider } from "../src/poller.js";
import {
  InMemoryDeadLetterSink,
  InMemoryIndexerWriter,
  PostgresDeadLetterSink,
  PostgresIndexerWriter,
} from "../src/writer.js";

function scSym(s: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(s);
}

function scAddr(pub: string): xdr.ScVal {
  return nativeToScVal(Address.fromString(pub), { type: "address" });
}

function scBytes32(buf: Buffer): xdr.ScVal {
  return xdr.ScVal.scvBytes(buf);
}

function scMap(entries: Array<[string, xdr.ScVal]>): xdr.ScVal {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return xdr.ScVal.scvMap(
    sorted.map(([k, val]) => new xdr.ScMapEntry({ key: scSym(k), val })),
  );
}

describe("@veritag/indexer XDR decoder, poller, and idempotent writer", () => {
  it("decodes base64 XDR Soroban contract events and projects full unit lifecycle idempotently", async () => {
    const brand = Keypair.random().publicKey();
    const serviceCenter = Keypair.random().publicKey();
    const alice = Keypair.random().publicKey();
    const bob = Keypair.random().publicKey();

    const batchId = sha256("BATCH-INDEXER-01");
    const root = sha256("MERKLE-ROOT-01");
    const unitId = sha256("UNIT-01");
    const reportHash = sha256("REPORT-01");
    const recallReason = sha256("RECALL-01");

    const rawEvents: RawSorobanEvent[] = [
      {
        id: "000100-1",
        ledger: 100,
        txHash: "tx1",
        topic: [scSym("brand_registered").toXDR("base64"), scAddr(brand).toXDR("base64")],
        value: scMap([["domain", xdr.ScVal.scvString("nordic-med.eu")]]).toXDR("base64"),
      },
      {
        id: "000101-1",
        ledger: 101,
        txHash: "tx2",
        topic: [scSym("brand_verified"), scAddr(brand)],
        value: scMap([]),
      },
      {
        id: "000102-1",
        ledger: 102,
        txHash: "tx3",
        topic: [scSym("batch_committed"), scAddr(brand), scBytes32(batchId)],
        value: scMap([
          ["root", scBytes32(root)],
          ["warranty_months", nativeToScVal(12, { type: "u32" })],
          ["unit_count", nativeToScVal(500n, { type: "u64" })],
        ]),
      },
      {
        id: "000103-1",
        ledger: 103,
        txHash: "tx4",
        topic: [scSym("unit_activated"), scBytes32(unitId)],
        value: scMap([
          ["brand", scAddr(brand)],
          ["batch_id", scBytes32(batchId)],
          ["owner", scAddr(alice)],
          ["warranty_expiry", nativeToScVal(1_800_000_000n, { type: "u64" })],
        ]),
      },
      {
        id: "000104-1",
        ledger: 104,
        txHash: "tx5",
        topic: [scSym("duplicate_attempt"), scBytes32(unitId)],
        value: scMap([["caller", scAddr(bob)]]),
      },
      {
        id: "000105-1",
        ledger: 105,
        txHash: "tx6",
        topic: [scSym("unit_transferred"), scBytes32(unitId)],
        value: scMap([
          ["from", scAddr(alice)],
          ["to", scAddr(bob)],
        ]),
      },
      {
        id: "000106-1",
        ledger: 106,
        txHash: "tx7",
        topic: [scSym("claim_filed"), scBytes32(unitId)],
        value: scMap([
          ["claim_id", nativeToScVal(1, { type: "u32" })],
          ["service_center", scAddr(serviceCenter)],
        ]),
      },
      {
        id: "000107-1",
        ledger: 107,
        txHash: "tx8",
        topic: [scSym("claim_resolved"), scBytes32(unitId)],
        value: scMap([
          ["claim_id", nativeToScVal(1, { type: "u32" })],
          ["outcome", nativeToScVal(3, { type: "u32" })], // Repaired = 3
          ["report_hash", scBytes32(reportHash)],
        ]),
      },
      {
        id: "000108-1",
        ledger: 108,
        txHash: "tx9",
        topic: [scSym("batch_recalled"), scAddr(brand), scBytes32(batchId)],
        value: scMap([["reason_hash", scBytes32(recallReason)]]),
      },
    ];

    // Quick sanity check on decoder directly
    const firstDecoded = decodeRegistryEvent(rawEvents[0]!);
    expect(firstDecoded?.type).toBe("brand_registered");

    const writer = new InMemoryIndexerWriter();
    let latestChainLedger = 108;
    let pollCalls = 0;

    const mockProvider: SorobanEventsProvider = {
      async fetchEvents(params) {
        pollCalls++;
        if (pollCalls === 1) {
          expect(params.cursor).toBeUndefined();
          return {
            latestLedger: latestChainLedger,
            cursor: "000108-1",
            events: rawEvents,
          };
        }
        // Second call replays last event + advances latestLedger to 112 so unconfirmed events finalize
        expect(params.cursor).toBe("000108-1");
        return {
          latestLedger: latestChainLedger,
          cursor: "000108-1",
          events: rawEvents.slice(-1),
        };
      },
    };

    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider: mockProvider,
      writer,
      confirmationLedgers: 2,
    });

    const cycle1 = await poller.pollOnce();
    expect(cycle1.fetched).toBe(9);
    expect(cycle1.applied).toBe(9);

    // Events at ledgers 107 and 108 are within 2 ledgers of 108, so not yet finalized
    expect(writer.events.get("000106-1")?.finalized).toBe(true);
    expect(writer.events.get("000107-1")?.finalized).toBe(false);
    expect(writer.events.get("000108-1")?.finalized).toBe(false);

    // Advance chain head & replay -> zero duplicate state mutations, all pending events finalized!
    latestChainLedger = 112;
    const cycle2 = await poller.pollOnce();
    expect(cycle2.fetched).toBe(1);
    expect(cycle2.applied).toBe(0);
    expect(cycle2.finalized).toBe(1);
    expect(writer.events.get("000107-1")?.finalized).toBe(true);
    expect(writer.events.get("000108-1")?.finalized).toBe(true);

    const unitHex = unitId.toString("hex");
    const projectedUnit = writer.units.get(unitHex)!;
    expect(projectedUnit.owner).toBe(bob);
    expect(projectedUnit.duplicateAttempts).toBe(1);
    expect(projectedUnit.claimsUsed).toBe(1);
    expect(projectedUnit.status).toBe("Recalled");

    const projectedClaim = writer.claims.get(`${unitHex}:1`)!;
    expect(projectedClaim.outcome).toBe("Repaired");
    expect(projectedClaim.reportHash).toBe(reportHash.toString("hex"));
  });

  it("backfills ledger ranges across pages and executes PostgresIndexerWriter SQL transactions", async () => {
    expect(parseCliArgs(["--backfill", "--from", "50", "--to", "150"])).toEqual({
      backfill: true,
      fromLedger: 50,
      toLedger: 150,
    });

    const brand = Keypair.random().publicKey();
    const rawPage1: RawSorobanEvent[] = [
      {
        id: "000050-1",
        ledger: 50,
        txHash: "tx50",
        topic: [scSym("brand_registered"), scAddr(brand)],
        value: scMap([["domain", xdr.ScVal.scvString("helvetia.ch")]]),
      },
    ];
    const rawPage2: RawSorobanEvent[] = [
      {
        id: "000080-1",
        ledger: 80,
        txHash: "tx80",
        topic: [scSym("brand_verified"), scAddr(brand)],
        value: scMap([]),
      },
    ];

    const seenIds = new Set<string>();
    const executedSql: string[] = [];

    const mockClient = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push(sql.trim());
        if (sql.includes("INSERT INTO unit_events")) {
          const evId = String(params[0]);
          if (seenIds.has(evId)) {
            return { rowCount: 0, rows: [] };
          }
          seenIds.add(evId);
          return { rowCount: 1, rows: [{ id: evId }] };
        }
        return { rowCount: 1, rows: [] };
      },
      release: () => {},
    };

    const mockPool = {
      connect: async () => mockClient,
      query: async (sql: string) => {
        executedSql.push(sql.trim());
        return { rowCount: 0, rows: [] };
      },
      end: async () => {},
    } as unknown as pg.Pool;

    const pgWriter = new PostgresIndexerWriter(mockPool);
    let pageCall = 0;
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        pageCall++;
        if (pageCall === 1) {
          return { latestLedger: 120, cursor: "c1", events: rawPage1 };
        }
        return { latestLedger: 120, cursor: "c2", events: rawPage2 };
      },
    };

    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider,
      writer: pgWriter,
    });

    const summary = await poller.backfillRange(50, 80);
    expect(summary).toEqual({ pages: 2, fetched: 2, applied: 2 });
    expect(executedSql.some((s) => s.includes("INSERT INTO brands"))).toBe(true);
    expect(executedSql.some((s) => s.includes("UPDATE brands SET verified = TRUE"))).toBe(true);

    // Re-applying an already-seen event is idempotently ignored
    const duplicateDecoded = decodeRegistryEvent(rawPage1[0]!)!;
    const dupRes = await pgWriter.applyEvent(duplicateDecoded, true);
    expect(dupRes.applied).toBe(false);
  });

  it("materializes provenance edges across activation, multiple transfers, and retirement", async () => {
    const brand = Keypair.random().publicKey();
    const distributor = Keypair.random().publicKey();
    const retailer = Keypair.random().publicKey();
    const consumer = Keypair.random().publicKey();
    const batchId = sha256("BATCH-PROV-01");
    const unitId = sha256("UNIT-PROV-01");
    const reportHash = sha256("REPORT-PROV-01");

    const rawEvents: RawSorobanEvent[] = [
      {
        id: "000200-1",
        ledger: 200,
        txHash: "tx-act",
        ledgerClosedAt: "2026-01-01T00:00:00.000Z",
        topic: [scSym("unit_activated"), scBytes32(unitId)],
        value: scMap([
          ["brand", scAddr(brand)],
          ["batch_id", scBytes32(batchId)],
          ["owner", scAddr(distributor)],
          ["warranty_expiry", nativeToScVal(1_900_000_000n, { type: "u64" })],
        ]),
      },
      {
        id: "000201-1",
        ledger: 201,
        txHash: "tx-xfer-1",
        ledgerClosedAt: "2026-01-02T00:00:00.000Z",
        topic: [scSym("unit_transferred"), scBytes32(unitId)],
        value: scMap([
          ["from", scAddr(distributor)],
          ["to", scAddr(retailer)],
        ]),
      },
      {
        id: "000202-1",
        ledger: 202,
        txHash: "tx-xfer-2",
        ledgerClosedAt: "2026-01-03T00:00:00.000Z",
        topic: [scSym("unit_transferred"), scBytes32(unitId)],
        value: scMap([
          ["from", scAddr(retailer)],
          ["to", scAddr(consumer)],
        ]),
      },
      {
        id: "000203-1",
        ledger: 203,
        txHash: "tx-retire",
        ledgerClosedAt: "2026-01-04T00:00:00.000Z",
        topic: [scSym("claim_resolved"), scBytes32(unitId)],
        value: scMap([
          ["claim_id", nativeToScVal(1, { type: "u32" })],
          ["outcome", nativeToScVal(4, { type: "u32" })], // Replaced = 4 -> Retired
          ["report_hash", scBytes32(reportHash)],
        ]),
      },
    ];

    const writer = new InMemoryIndexerWriter();
    for (const raw of rawEvents) {
      const decoded = decodeRegistryEvent(raw)!;
      await writer.applyEvent(decoded, true);
    }

    const unitHex = unitId.toString("hex");
    const unitEdges = writer.provenanceEdges.filter((e) => e.unitId === unitHex);
    expect(unitEdges).toHaveLength(4);
    expect(unitEdges.map((e) => [e.fromNode, e.toNode, e.transitionType])).toEqual([
      [brand, distributor, "UnitActivated"],
      [distributor, retailer, "UnitTransferred"],
      [retailer, consumer, "UnitTransferred"],
      [consumer, "RETIRED", "UnitRetired"],
    ]);

    const executedSql: string[] = [];
    const mockClient = {
      query: async (sql: string) => {
        executedSql.push(sql.trim());
        return { rowCount: 1, rows: [{ id: "ok" }] };
      },
      release: () => {},
    };
    const mockPool = {
      connect: async () => mockClient,
      query: async () => ({ rowCount: 0, rows: [] }),
      end: async () => {},
    } as unknown as pg.Pool;

    const pgWriter = new PostgresIndexerWriter(mockPool);
    for (const raw of rawEvents) {
      await pgWriter.applyEvent(decodeRegistryEvent(raw)!, true);
    }
    expect(
      executedSql.filter((s) => s.includes("INSERT INTO unit_provenance_edges")).length,
    ).toBe(4);
  });

  it("reports healthy or lagging status via IndexerPoller and /healthz HTTP server", async () => {
    const writer = new InMemoryIndexerWriter();
    let shouldFail = false;
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        if (shouldFail) {
          throw new Error("RPC connection stalled");
        }
        return { latestLedger: 500, cursor: "c-500", events: [] };
      },
    };
    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider,
      writer,
    });

    await poller.pollOnce();
    expect(poller.getHealthStatus(50)).toEqual({
      status: "healthy",
      lag: 0,
      latestLedger: 500,
      currentLedger: 500,
      lastPollError: null,
      watchedContracts: 1,
    });

    const server = createHealthServer(poller, 50);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      const healthyRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(healthyRes.status).toBe(200);
      const healthyBody = (await healthyRes.json()) as {
        status: string;
        lag: number;
        latestLedger: number | null;
        currentLedger: number;
        lastPollError: string | null;
        watchedContracts: number;
      };
      expect(healthyBody).toEqual({
        status: "healthy",
        lag: 0,
        latestLedger: 500,
        currentLedger: 500,
        lastPollError: null,
        watchedContracts: 1,
      });

      const metricsRes = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.headers.get("content-type")).toContain("text/plain; version=0.0.4");
      const metricsText = await metricsRes.text();
      expect(metricsText).toContain("# TYPE veritag_indexer_events_fetched_total counter");
      expect(metricsText).toContain("veritag_indexer_current_ledger 500");
      expect(metricsText).toContain("veritag_indexer_latest_network_ledger 500");
      expect(metricsText).toContain("veritag_indexer_watched_contracts 1");
      expect(metricsText).toContain("veritag_indexer_up 1");

      shouldFail = true;
      await expect(poller.pollOnce()).rejects.toThrow("RPC connection stalled");
      expect(poller.getHealthStatus(50).status).toBe("lagging");

      const laggingRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(laggingRes.status).toBe(503);
      const laggingBody = (await laggingRes.json()) as {
        status: string;
        lag: number;
        lastPollError: string | null;
      };
      expect(laggingBody.status).toBe("lagging");
      expect(laggingBody.lastPollError).toBe("RPC connection stalled");

      const errMetricsRes = await fetch(`http://127.0.0.1:${port}/metrics`);
      const errMetricsText = await errMetricsRes.text();
      expect(errMetricsText).toContain("veritag_indexer_poll_errors_total 1");
      expect(errMetricsText).toContain("veritag_indexer_up 0");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isolates malformed XDR poison-pill events into DLQ while applying valid events and advancing cursor", async () => {
    const brand1 = Keypair.random().publicKey();
    const brand2 = Keypair.random().publicKey();

    const validBefore: RawSorobanEvent = {
      id: "000300-1",
      ledger: 300,
      txHash: "tx-300",
      topic: [scSym("brand_registered").toXDR("base64"), scAddr(brand1).toXDR("base64")],
      value: scMap([["domain", xdr.ScVal.scvString("valid-before.ch")]]).toXDR("base64"),
    };
    const malformedMiddle: RawSorobanEvent = {
      id: "000301-1",
      ledger: 301,
      txHash: "tx-301",
      topic: ["!!!not-valid-base64-xdr!!!"],
      value: "!!!corrupt!!!",
    };
    const validAfter: RawSorobanEvent = {
      id: "000302-1",
      ledger: 302,
      txHash: "tx-302",
      topic: [scSym("brand_registered").toXDR("base64"), scAddr(brand2).toXDR("base64")],
      value: scMap([["domain", xdr.ScVal.scvString("valid-after.ch")]]).toXDR("base64"),
    };

    const writer = new InMemoryIndexerWriter();
    const dlq = new InMemoryDeadLetterSink();
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        return {
          latestLedger: 305,
          cursor: "cursor-302",
          events: [validBefore, malformedMiddle, validAfter],
        };
      },
    };

    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider,
      writer,
      deadLetterSink: dlq,
      poisonPillPolicy: "dead-letter",
    });

    const stats = await poller.pollOnce();
    expect(stats.fetched).toBe(3);
    expect(stats.applied).toBe(2);
    expect(writer.brands.get(brand1)?.domain).toBe("valid-before.ch");
    expect(writer.brands.get(brand2)?.domain).toBe("valid-after.ch");
    expect(await writer.getCursor()).toEqual({ lastLedger: 305, lastCursor: "cursor-302" });

    expect(dlq.entries).toHaveLength(1);
    expect(dlq.entries[0]?.raw.id).toBe("000301-1");
    expect(dlq.entries[0]?.stage).toBe("decode");
    expect(poller.getMetrics().eventsFailedTotal).toBe(1);

    // PostgresDeadLetterSink records into dead_letter_events
    const dlqQueries: string[] = [];
    const mockDlqPool = {
      query: async (sql: string) => {
        dlqQueries.push(sql);
        return { rowCount: 1, rows: [] };
      },
      end: async () => {},
    } as unknown as pg.Pool;
    const pgDlq = new PostgresDeadLetterSink(mockDlqPool);
    await pgDlq.recordDeadLetter(malformedMiddle, new Error("bad XDR"), "decode");
    expect(dlqQueries.some((q) => q.includes("INSERT INTO dead_letter_events"))).toBe(true);

    // fail-fast policy aborts without advancing cursor
    const failFastWriter = new InMemoryIndexerWriter();
    const failFastPoller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider,
      writer: failFastWriter,
      poisonPillPolicy: "fail-fast",
    });
    await expect(failFastPoller.pollOnce()).rejects.toThrow();
    expect(await failFastWriter.getCursor()).toEqual({ lastLedger: 0, lastCursor: "" });
  });

  it("batches PostgreSQL event writes and cursor updates in a single transaction with atomic rollback", async () => {
    const brand1 = Keypair.random().publicKey();
    const brand2 = Keypair.random().publicKey();
    const event1 = decodeRegistryEvent({
      id: "000400-1",
      ledger: 400,
      txHash: "tx-400",
      topic: [scSym("brand_registered"), scAddr(brand1)],
      value: scMap([["domain", xdr.ScVal.scvString("batch-one.ch")]]),
    })!;
    const event2 = decodeRegistryEvent({
      id: "000401-1",
      ledger: 401,
      txHash: "tx-401",
      topic: [scSym("brand_registered"), scAddr(brand2)],
      value: scMap([["domain", xdr.ScVal.scvString("batch-two.ch")]]),
    })!;

    let connectCount = 0;
    const executedSql: string[] = [];
    const mockClient = {
      query: async (sql: string) => {
        executedSql.push(sql.trim());
        return { rowCount: 1, rows: [{ id: "ok" }] };
      },
      release: () => {},
    };
    const mockPool = {
      connect: async () => {
        connectCount++;
        return mockClient;
      },
      query: async () => ({ rowCount: 0, rows: [] }),
      end: async () => {},
    } as unknown as pg.Pool;

    const pgWriter = new PostgresIndexerWriter(mockPool);
    const batchRes = await pgWriter.applyEventBatch(
      [
        { event: event1, finalized: true },
        { event: event2, finalized: false },
      ],
      { lastLedger: 401, lastCursor: "cursor-401" },
    );

    expect(batchRes.applied).toBe(2);
    expect(connectCount).toBe(1);
    expect(executedSql.filter((s) => s === "BEGIN")).toHaveLength(1);
    expect(executedSql.filter((s) => s === "COMMIT")).toHaveLength(1);
    expect(executedSql.some((s) => s.includes("INSERT INTO indexer_state"))).toBe(true);

    // Mid-batch failure triggers ROLLBACK and does not commit cursor
    const rollbackSql: string[] = [];
    const failingClient = {
      query: async (sql: string, params?: unknown[]) => {
        rollbackSql.push(sql.trim());
        if (sql.includes("INSERT INTO brands") && params?.[0] === brand2) {
          throw new Error("Simulated mid-batch DB failure");
        }
        return { rowCount: 1, rows: [{ id: "ok" }] };
      },
      release: () => {},
    };
    const failingPool = {
      connect: async () => failingClient,
      query: async () => ({ rowCount: 0, rows: [] }),
      end: async () => {},
    } as unknown as pg.Pool;

    const failingWriter = new PostgresIndexerWriter(failingPool);
    await expect(
      failingWriter.applyEventBatch(
        [
          { event: event1, finalized: true },
          { event: event2, finalized: true },
        ],
        { lastLedger: 401, lastCursor: "cursor-401" },
      ),
    ).rejects.toThrow("Simulated mid-batch DB failure");

    expect(rollbackSql.filter((s) => s === "BEGIN")).toHaveLength(1);
    expect(rollbackSql.filter((s) => s === "ROLLBACK")).toHaveLength(1);
    expect(rollbackSql.some((s) => s === "COMMIT")).toBe(false);
    expect(rollbackSql.some((s) => s.includes("INSERT INTO indexer_state"))).toBe(false);
  });

  it("shuts down polling loop, abortable sleep, health server, and writer cleanly on abort", async () => {
    const writer = new InMemoryIndexerWriter();
    const closeSpy = vi.spyOn(writer, "close");

    let pollCount = 0;
    const controller = new AbortController();
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        pollCount++;
        // Abort during first poll; loop should finish in-flight pollOnce and exit cleanly
        controller.abort();
        return { latestLedger: 700, cursor: "c-700", events: [] };
      },
    };

    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider,
      writer,
    });

    const healthServer = createHealthServer(poller, 50);
    await new Promise<void>((resolve) => healthServer.listen(0, resolve));
    const closeServerSpy = vi.spyOn(healthServer, "close");

    await runIndexerLoop({
      poller,
      pollIntervalMs: 60_000,
      signal: controller.signal,
    });

    expect(pollCount).toBe(1);

    // Verify abortableSleep resolves immediately on abort without waiting 60s
    const sleepController = new AbortController();
    const sleepPromise = abortableSleep(60_000, sleepController.signal);
    sleepController.abort();
    await sleepPromise;

    await shutdown({ healthServer, writer });
    expect(closeServerSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe("@veritag/indexer AlertService webhook dispatcher", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("dispatches BatchRecalled alerts to Discord and Slack with formatted markdown", async () => {
    const discordUrl = "https://discord.example/webhook";
    const slackUrl = "https://slack.example/webhook";
    const contractId = "CCONTRACT123";

    const alerts = new AlertService({
      discordUrl,
      slackUrl,
      contractId,
      network: "testnet",
    });

    const event = {
      type: "batch_recalled" as const,
      id: "alert-recall-001",
      ledger: 500,
      txHash: "tx-recall-hash-001",
      createdAt: "2026-01-15T10:00:00Z",
      brand: "GBRANDADDRESS001",
      batchId: "batch-id-abc",
      reasonHash: "reason-hash-abc",
    };

    await alerts.dispatchAlert(event, { brandDomain: "nordic-med.eu" });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const discordCall = fetchMock.mock.calls[0]!;
    expect(discordCall[0]).toBe(discordUrl);
    const discordBody = JSON.parse(discordCall[1].body as string);
    expect(discordBody.content).toContain("Batch Recalled");
    expect(discordBody.content).toContain("nordic-med.eu");
    expect(discordBody.content).toContain("batch-id-abc");
    expect(discordBody.content).toContain("CCONTRACT123");
    expect(discordBody.content).toContain("stellar.expert/explorer/testnet/tx/tx-recall-hash-001");

    const slackCall = fetchMock.mock.calls[1]!;
    expect(slackCall[0]).toBe(slackUrl);
    const slackBody = JSON.parse(slackCall[1].body as string);
    expect(slackBody.text).toContain("Batch Recalled");
    expect(slackBody.text).toContain("nordic-med.eu");
  });

  it("dispatches UnitFlagged alerts with severity and contract ID", async () => {
    const alerts = new AlertService({
      discordUrl: "https://discord.example/webhook",
      contractId: "CCONTRACT456",
      network: "testnet",
    });

    const event = {
      type: "unit_flagged" as const,
      id: "alert-flag-001",
      ledger: 501,
      txHash: "tx-flag-hash-001",
      createdAt: "2026-01-15T11:00:00Z",
      unitId: "unit-id-xyz",
      reasonHash: "flag-reason-hash",
    };

    await alerts.dispatchAlert(event, { brandDomain: "helvetia.ch" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0]!;
    const body = JSON.parse(call[1].body as string);
    expect(body.content).toContain("Unit Flagged");
    expect(body.content).toContain("helvetia.ch");
    expect(body.content).toContain("unit-id-xyz");
    expect(body.content).toContain("CCONTRACT456");
    expect(body.content).toContain("stellar.expert/explorer/testnet/tx/tx-flag-hash-001");
  });

  it("handles webhook delivery failures gracefully without throwing", async () => {
    fetchMock = vi.fn().mockRejectedValue(new Error("Connection refused"));
    vi.stubGlobal("fetch", fetchMock);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const alerts = new AlertService({
      discordUrl: "https://discord.example/webhook",
      slackUrl: "https://slack.example/webhook",
    });

    const event = {
      type: "batch_recalled" as const,
      id: "alert-fail-001",
      ledger: 600,
      txHash: "tx-fail-001",
      createdAt: "2026-01-15T12:00:00Z",
      brand: "GBRAND002",
      batchId: "batch-fail",
      reasonHash: "reason-fail",
    };

    // Should not throw
    await expect(alerts.dispatchAlert(event)).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("InMemoryIndexerWriter dispatches alerts when processing BatchRecalled and UnitFlagged events", async () => {
    const brand = Keypair.random().publicKey();
    const batchId = sha256("ALERT-BATCH-01").toString("hex");
    const unitId = sha256("ALERT-UNIT-01").toString("hex");

    const alerts = new AlertService({
      discordUrl: "https://discord.example/webhook",
      slackUrl: "https://slack.example/webhook",
      contractId: "CCONTRACT789",
      network: "testnet",
    });

    const writer = new InMemoryIndexerWriter(alerts);

    // Register brand so the writer has domain context for alerts
    await writer.applyEvent(
      {
        type: "brand_registered",
        id: "brand-reg-01",
        ledger: 100,
        txHash: "tx-brand-reg",
        createdAt: "2026-01-10T08:00:00Z",
        brand,
        domain: "chronos-watches.swiss",
      },
      true,
    );

    await writer.applyEvent(
      {
        type: "batch_committed",
        id: "batch-com-01",
        ledger: 101,
        txHash: "tx-batch-com",
        createdAt: "2026-01-10T09:00:00Z",
        brand,
        batchId,
        root: sha256("ROOT").toString("hex"),
        warrantyMonths: 24,
        unitCount: 100,
      },
      true,
    );

    await writer.applyEvent(
      {
        type: "unit_activated",
        id: "unit-act-01",
        ledger: 102,
        txHash: "tx-unit-act",
        createdAt: "2026-01-10T10:00:00Z",
        unitId,
        brand,
        batchId,
        owner: Keypair.random().publicKey(),
        warrantyExpiry: 1_900_000_000,
      },
      true,
    );

    fetchMock.mockClear();

    // BatchRecalled → should trigger alert with brand domain
    await writer.applyEvent(
      {
        type: "batch_recalled",
        id: "batch-recall-01",
        ledger: 103,
        txHash: "tx-recall-final",
        createdAt: "2026-01-15T10:00:00Z",
        brand,
        batchId,
        reasonHash: "recall-reason-hash",
      },
      true,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const recallBody = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(recallBody.content).toContain("chronos-watches.swiss");
    expect(recallBody.content).toContain("Batch Recalled");

    fetchMock.mockClear();

    // UnitFlagged → should trigger alert with brand domain looked up from unit
    await writer.applyEvent(
      {
        type: "unit_flagged",
        id: "unit-flag-01",
        ledger: 104,
        txHash: "tx-flag-final",
        createdAt: "2026-01-15T11:00:00Z",
        unitId,
        reasonHash: "flag-reason-hash",
      },
      true,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const flagBody = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(flagBody.content).toContain("Unit Flagged");
    expect(flagBody.content).toContain("chronos-watches.swiss");

    // Duplicate event should NOT re-trigger alert (idempotent)
    fetchMock.mockClear();
    await writer.applyEvent(
      {
        type: "batch_recalled",
        id: "batch-recall-01",
        ledger: 103,
        txHash: "tx-recall-final",
        createdAt: "2026-01-15T10:00:00Z",
        brand,
        batchId,
        reasonHash: "recall-reason-hash",
      },
      true,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries HTTP 429 with Retry-After, exhausts HTTP 500 retries, and handles timeouts without throwing", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. HTTP 429 followed by 200 OK
    const headers429 = new Headers({ "Retry-After": "0" });
    fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: headers429,
        text: async () => "rate limited",
      })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    const alerts429 = new AlertService({
      discordUrl: "https://discord.example/webhook",
      maxRetries: 2,
      retryBaseDelayMs: 1,
      timeoutMs: 2500,
    });

    const recallEvent = {
      type: "batch_recalled" as const,
      id: "alert-429-001",
      ledger: 700,
      txHash: "tx-429-001",
      createdAt: "2026-01-15T13:00:00Z",
      brand: "GBRAND429",
      batchId: "batch-429",
      reasonHash: "reason-429",
    };

    await expect(alerts429.dispatchAlert(recallEvent)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
    expect(errorSpy).not.toHaveBeenCalled();

    // 2. HTTP 500 retry exhaustion (1 initial + 2 retries = 3 calls), never throws
    fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      text: async () => "upstream error",
    });
    vi.stubGlobal("fetch", fetchMock);

    const alerts500 = new AlertService({
      slackUrl: "https://slack.example/webhook",
      maxRetries: 2,
      retryBaseDelayMs: 1,
    });

    await expect(alerts500.dispatchAlert(recallEvent)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(errorSpy).toHaveBeenCalled();

    // 3. Request timeout (AbortError / TimeoutError), never throws
    errorSpy.mockClear();
    const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    fetchMock = vi.fn().mockRejectedValue(timeoutErr);
    vi.stubGlobal("fetch", fetchMock);

    const alertsTimeout = new AlertService({
      telegramUrl: "https://telegram.example/webhook",
      maxRetries: 1,
      retryBaseDelayMs: 1,
      timeoutMs: 50,
    });

    await expect(alertsTimeout.dispatchAlert(recallEvent)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it("sends HMAC-SHA256 signed generic webhooks and supports duplicate_attempt and batch_frozen subscriptions", async () => {
    const secret = "whsec_veritag_test_secret";
    const webhookUrl = "https://monitor.example.com/webhooks/veritag";

    // Default subscriptions should skip duplicate_attempt and batch_frozen
    const defaultAlerts = new AlertService({
      webhookUrl,
      webhookSecret: secret,
      contractId: "CCONTRACT_HMAC",
      network: "mainnet",
    });

    const dupEvent = {
      type: "duplicate_attempt" as const,
      id: "alert-dup-001",
      ledger: 800,
      txHash: "tx-dup-001",
      createdAt: "2026-01-15T14:00:00Z",
      unitId: "unit-dup-001",
      caller: "GCALLER001",
    };

    const frozenEvent = {
      type: "batch_frozen" as const,
      id: "alert-frozen-001",
      ledger: 801,
      txHash: "tx-frozen-001",
      createdAt: "2026-01-15T14:05:00Z",
      brand: "GBRAND_FROZEN",
      batchId: "batch-frozen-001",
    };

    await defaultAlerts.dispatchAlert(dupEvent);
    await defaultAlerts.dispatchAlert(frozenEvent);
    expect(fetchMock).not.toHaveBeenCalled();

    // Opt-in subscriptions should dispatch both with valid HMAC-SHA256 headers
    const subscribedAlerts = new AlertService({
      webhookUrl,
      webhookSecret: secret,
      contractId: "CCONTRACT_HMAC",
      network: "mainnet",
      subscribedEvents: ["batch_recalled", "unit_flagged", "duplicate_attempt", "batch_frozen"],
    });

    await subscribedAlerts.dispatchAlert(dupEvent, { brandDomain: "luxury.example" });
    await subscribedAlerts.dispatchAlert(frozenEvent, { brandDomain: "luxury.example" });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [dupUrl, dupInit] = fetchMock.mock.calls[0]!;
    expect(dupUrl).toBe(webhookUrl);
    const dupHeaders = dupInit.headers as Record<string, string>;
    const dupTs = dupHeaders["X-Veritag-Timestamp"]!;
    const dupSig = dupHeaders["X-Veritag-Signature"]!;
    const dupBody = dupInit.body as string;
    const expectedDupSig = `sha256=${createHmac("sha256", secret).update(`${dupTs}.${dupBody}`).digest("hex")}`;
    expect(dupSig).toBe(expectedDupSig);

    const parsedDup = JSON.parse(dupBody);
    expect(parsedDup).toMatchObject({
      event: "duplicate_attempt",
      severity: "high",
      contractId: "CCONTRACT_HMAC",
      brandDomain: "luxury.example",
      ledger: 800,
      txHash: "tx-dup-001",
      timestamp: "2026-01-15T14:00:00Z",
      data: {
        unitId: "unit-dup-001",
        caller: "GCALLER001",
      },
      links: {
        tx: "https://stellar.expert/explorer/public/tx/tx-dup-001",
        contract: "https://stellar.expert/explorer/public/contract/CCONTRACT_HMAC",
      },
    });

    const [, frozenInit] = fetchMock.mock.calls[1]!;
    const parsedFrozen = JSON.parse(frozenInit.body as string);
    expect(parsedFrozen).toMatchObject({
      event: "batch_frozen",
      severity: "high",
      brandDomain: "luxury.example",
      data: {
        brand: "GBRAND_FROZEN",
        batchId: "batch-frozen-001",
      },
    });
  });
});

describe("@veritag/indexer passkey persistence and ledger partitioning", () => {
  it("hydrates dynamically discovered passkey accounts on restarted pollers and projects lifecycle events", async () => {
    const factoryId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
    const accountId = "CDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
    const recoveryAddr = Keypair.random().publicKey();
    const cred1 = sha256("CRED-1");
    const cred2 = sha256("CRED-2");
    const cred3 = sha256("CRED-3");

    const writer = new InMemoryIndexerWriter();

    // First poller discovers account_deployed from account_factory
    const deployEvent: RawSorobanEvent = {
      id: "000900-1",
      ledger: 900,
      txHash: "tx-deploy",
      contractId: factoryId,
      topic: [scSym("account_deployed"), scAddr(accountId)],
      value: scMap([
        ["account", scAddr(accountId)],
        ["credential_id", scBytes32(cred1)],
      ]),
    };

    const poller1 = new IndexerPoller({
      contractIds: [factoryId],
      contractKinds: { [factoryId]: "account_factory" },
      provider: {
        async fetchEvents() {
          return { latestLedger: 900, cursor: "c-900", events: [deployEvent] };
        },
      },
      writer,
    });

    await poller1.pollOnce();
    expect(poller1.getWatchedContractIds()).toContain(accountId);
    expect(await writer.listWatchedPasskeyAccounts()).toEqual([accountId]);

    // Restarted poller (fresh instance) hydrates accountId from writer and receives passkey events
    const observedContractIds: string[][] = [];
    const lifecycleEvents: RawSorobanEvent[] = [
      {
        id: "000901-1",
        ledger: 901,
        txHash: "tx-add",
        contractId: accountId,
        topic: [scSym("passkey_added"), scBytes32(cred2)],
        value: scMap([["credential_id", scBytes32(cred2)]]),
      },
      {
        id: "000902-1",
        ledger: 902,
        txHash: "tx-rotate",
        contractId: accountId,
        topic: [scSym("passkey_rotated"), scBytes32(cred3)],
        value: scMap([
          ["old_credential_id", scBytes32(cred1)],
          ["new_credential_id", scBytes32(cred3)],
        ]),
      },
      {
        id: "000903-1",
        ledger: 903,
        txHash: "tx-remove",
        contractId: accountId,
        topic: [scSym("passkey_removed"), scBytes32(cred2)],
        value: scMap([["credential_id", scBytes32(cred2)]]),
      },
      {
        id: "000904-1",
        ledger: 904,
        txHash: "tx-recovery",
        contractId: accountId,
        topic: [scSym("recovery_updated"), scAddr(recoveryAddr)],
        value: scMap([["recovery", scAddr(recoveryAddr)]]),
      },
    ];

    const poller2 = new IndexerPoller({
      contractIds: [factoryId],
      contractKinds: { [factoryId]: "account_factory" },
      provider: {
        async fetchEvents(params) {
          observedContractIds.push([...(params.contractIds ?? [])]);
          return { latestLedger: 905, cursor: "c-905", events: lifecycleEvents };
        },
      },
      writer,
    });

    await poller2.pollOnce();
    expect(observedContractIds[0]).toContain(accountId);

    const walletState = writer.passkeyWallets.get(accountId)!;
    expect(walletState.deployed).toBe(true);
    expect(Array.from(walletState.credentialIds)).toEqual([cred3.toString("hex")]);
    expect(walletState.recoveryAddress).toBe(recoveryAddr);

    // Verify PostgresIndexerWriter SQL for passkey lifecycle and hydration
    const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
    const mockClient = {
      query: async (sql: string, params: unknown[] = []) => {
        pgQueries.push({ sql: sql.trim(), params });
        if (sql.includes("INSERT INTO unit_events")) {
          return { rowCount: 1, rows: [{ id: params[0] }] };
        }
        return { rowCount: 1, rows: [] };
      },
      release: () => {},
    };
    const mockPool = {
      connect: async () => mockClient,
      query: async (sql: string, params: unknown[] = []) => {
        pgQueries.push({ sql: sql.trim(), params });
        if (sql.includes("SELECT DISTINCT wallet_address FROM passkey_wallets")) {
          return { rowCount: 1, rows: [{ wallet_address: accountId }] };
        }
        return { rowCount: 0, rows: [] };
      },
      end: async () => {},
    } as unknown as pg.Pool;

    const pgWriter = new PostgresIndexerWriter(mockPool);
    expect(await pgWriter.listWatchedPasskeyAccounts()).toEqual([accountId]);

    await pgWriter.applyEvent(
      {
        type: "passkey_added",
        id: "pg-pk-1",
        ledger: 910,
        txHash: "tx-pg-1",
        createdAt: "2026-01-16T00:00:00Z",
        account: accountId,
        credentialId: cred2.toString("hex"),
      },
      true,
    );
    await pgWriter.applyEvent(
      {
        type: "passkey_rotated",
        id: "pg-pk-2",
        ledger: 911,
        txHash: "tx-pg-2",
        createdAt: "2026-01-16T00:01:00Z",
        account: accountId,
        oldCredentialId: cred2.toString("hex"),
        newCredentialId: cred3.toString("hex"),
      },
      true,
    );
    await pgWriter.applyEvent(
      {
        type: "passkey_removed",
        id: "pg-pk-3",
        ledger: 912,
        txHash: "tx-pg-3",
        createdAt: "2026-01-16T00:02:00Z",
        account: accountId,
        credentialId: cred3.toString("hex"),
      },
      true,
    );
    await pgWriter.applyEvent(
      {
        type: "recovery_updated",
        id: "pg-pk-4",
        ledger: 913,
        txHash: "tx-pg-4",
        createdAt: "2026-01-16T00:03:00Z",
        account: accountId,
        recovery: recoveryAddr,
      },
      true,
    );

    expect(pgQueries.some((q) => q.sql.includes("INSERT INTO passkey_wallets"))).toBe(true);
    expect(pgQueries.some((q) => q.sql.includes("DELETE FROM passkey_wallets"))).toBe(true);
    expect(
      pgQueries.some((q) =>
        q.sql.includes("UPDATE passkey_wallets SET recovery_address = $2"),
      ),
    ).toBe(true);
  });

  it("validates partition bounds, deduplicates bucket DDL, and ensures partitions during polling", async () => {
    const ddlStatements: string[] = [];
    const mockPool = {
      connect: async () => ({
        query: async () => ({ rowCount: 1, rows: [{ id: "ok" }] }),
        release: () => {},
      }),
      query: async (sql: string) => {
        if (sql.includes("CREATE TABLE IF NOT EXISTS")) {
          ddlStatements.push(sql.trim());
        }
        return { rowCount: 0, rows: [] };
      },
      end: async () => {},
    } as unknown as pg.Pool;

    const pgWriter = new PostgresIndexerWriter(mockPool);

    // Invalid argument rejection
    await expect(pgWriter.ensurePartitionsForLedger(-1)).rejects.toThrow("Invalid currentLedger");
    await expect(pgWriter.ensurePartitionsForLedger(1.5)).rejects.toThrow("Invalid currentLedger");
    await expect(pgWriter.ensurePartitionsForLedger(Number.NaN)).rejects.toThrow(
      "Invalid currentLedger",
    );
    await expect(pgWriter.ensurePartitionsForLedger(100, -1)).rejects.toThrow(
      "Invalid lookaheadPartitions",
    );
    await expect(pgWriter.ensurePartitionsForLedger(100, 1, 0)).rejects.toThrow(
      "Invalid partitionSize",
    );

    // First call in bucket [0, 100000) creates p0 and p100000 for both tables (4 DDL statements)
    await pgWriter.ensurePartitionsForLedger(50_000);
    expect(ddlStatements).toEqual([
      "CREATE TABLE IF NOT EXISTS raw_events_p0 PARTITION OF raw_events FOR VALUES FROM (0) TO (100000)",
      "CREATE TABLE IF NOT EXISTS unit_transfers_p0 PARTITION OF unit_transfers FOR VALUES FROM (0) TO (100000)",
      "CREATE TABLE IF NOT EXISTS raw_events_p100000 PARTITION OF raw_events FOR VALUES FROM (100000) TO (200000)",
      "CREATE TABLE IF NOT EXISTS unit_transfers_p100000 PARTITION OF unit_transfers FOR VALUES FROM (100000) TO (200000)",
    ]);

    // Same bucket call is memoized -> no additional DDL
    await pgWriter.ensurePartitionsForLedger(99_999);
    expect(ddlStatements).toHaveLength(4);

    // Crossing 100,000 boundary -> runs DDL for bucket 100,000
    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider: {
        async fetchEvents() {
          return { latestLedger: 100_050, cursor: "c-100050", events: [] };
        },
      },
      writer: pgWriter,
    });

    await poller.pollOnce();
    expect(ddlStatements).toHaveLength(8);
    expect(ddlStatements).toContain(
      "CREATE TABLE IF NOT EXISTS raw_events_p200000 PARTITION OF raw_events FOR VALUES FROM (200000) TO (300000)",
    );
  });
});
