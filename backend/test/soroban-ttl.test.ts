import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import { SorobanTransactionService } from "../src/services/soroban-tx.js";
import { TtlMaintenanceWorker } from "../src/services/ttl-worker.js";

describe("SorobanTransactionService & TtlMaintenanceWorker", () => {
  it("simulates reads, polls sendTransaction until SUCCESS, and restores expired footprint entries", async () => {
    const sponsorKp = Keypair.random();
    const userKp = Keypair.random();
    const config = {
      ...loadConfig({}),
      sponsorSecret: sponsorKp.secret(),
      networkPassphrase: Networks.TESTNET,
    };

    let getTxCalls = 0;
    const mockServer = {
      simulateTransaction: vi.fn(async () => ({
        id: "sim-1",
        latestLedger: 100,
        events: [],
        result: { retval: xdr.ScVal.scvU32(42) },
      })),
      getAccount: vi.fn(async (pub: string) => new Account(pub, "1")),
      sendTransaction: vi.fn(async () => ({ status: "PENDING", hash: "abc123" })),
      getTransaction: vi.fn(async () => {
        getTxCalls++;
        if (getTxCalls === 1) {
          return { status: rpc.Api.GetTransactionStatus.NOT_FOUND };
        }
        return {
          status: rpc.Api.GetTransactionStatus.SUCCESS,
          ledger: 555,
          returnValue: xdr.ScVal.scvBool(true),
        };
      }),
    } as unknown as rpc.Server;

    const svc = new SorobanTransactionService(config, mockServer);

    // simulateRead success
    const readRes = await svc.simulateRead<number>(config.registryContractId, "version");
    expect(readRes.ok).toBe(true);
    expect(readRes.result).toBe(42);

    // submitSponsoredEnvelope polls NOT_FOUND -> SUCCESS
    const tx = new TransactionBuilder(new Account(userKp.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: sponsorKp.publicKey(),
          asset: Asset.native(),
          amount: "1",
        }),
      )
      .setTimeout(30)
      .build();
    tx.sign(userKp);

    const submitRes = await svc.submitSponsoredEnvelope(tx.toXDR());
    expect(submitRes.status).toBe("SUCCESS");
    expect(submitRes.ledger).toBe(555);
    expect(submitRes.txHash).toBe("abc123");
    expect(getTxCalls).toBe(2);

    // ensureEntriesRestored returns false when not a restore simulation
    const notRestore = await svc.ensureEntriesRestored({
      id: "sim-ok",
      latestLedger: 100,
      events: [],
    } as unknown as rpc.Api.SimulateTransactionSuccessResponse);
    expect(notRestore).toBe(false);

    // ensureEntriesRestored submits restoreFootprint when restorePreamble is present
    const restoreSim = {
      id: "sim-restore",
      latestLedger: 100,
      events: [],
      restorePreamble: {
        minResourceFee: "5000",
        transactionData: {
          build: () => new xdr.SorobanTransactionData({
            ext: new xdr.ExtensionPoint(0),
            resources: new xdr.SorobanResources({
              footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }),
              instructions: 0,
              diskReadBytes: 0,
              writeBytes: 0,
            }),
            resourceFee: xdr.Int64.fromString("0"),
          }),
        },
      },
      result: { retval: xdr.ScVal.scvVoid() },
    } as unknown as rpc.Api.SimulateTransactionRestoreResponse;

    const restored = await svc.ensureEntriesRestored(restoreSim);
    expect(restored).toBe(true);
    expect(mockServer.sendTransaction).toHaveBeenCalled();
  });

  it("falls back to SIMULATED_OFFLINE when RPC polling fails or errors", async () => {
    const userKp = Keypair.random();
    const config = {
      ...loadConfig({}),
      networkPassphrase: Networks.TESTNET,
    };

    const failingServer = {
      simulateTransaction: vi.fn(async () => ({
        id: "sim-err",
        latestLedger: 100,
        error: "HostError: unreachable",
      })),
      sendTransaction: vi.fn(async () => ({ status: "PENDING", hash: "failhash" })),
      getTransaction: vi.fn(async () => ({
        status: rpc.Api.GetTransactionStatus.FAILED,
      })),
    } as unknown as rpc.Server;

    const svc = new SorobanTransactionService(config, failingServer);
    const readErr = await svc.simulateRead(config.registryContractId, "bad_method");
    expect(readErr.ok).toBe(false);
    expect(readErr.error).toContain("HostError");

    const tx = new TransactionBuilder(new Account(userKp.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: userKp.publicKey(),
          asset: Asset.native(),
          amount: "1",
        }),
      )
      .setTimeout(30)
      .build();
    tx.sign(userKp);

    const fallbackRes = await svc.submitSponsoredEnvelope(tx.toXDR());
    expect(fallbackRes.status).toBe("SIMULATED_OFFLINE");
  });

  it("TtlMaintenanceWorker skips recalled/expired/non-active entries and continues on relay errors", async () => {
    const brand = Keypair.random().publicKey();
    const owner = Keypair.random().publicKey();
    const repo = new InMemoryRepository();
    const config = loadConfig({});

    const nowSec = Math.floor(Date.now() / 1000);
    await repo.insertBatch(
      {
        brand,
        batchId: "a".repeat(64),
        merkleRoot: "1".repeat(64),
        warrantyMonths: 12,
        productMetaHash: "2".repeat(64),
        unitCount: 1,
        recalled: false,
        recallReasonHash: null,
        createdAt: new Date().toISOString(),
      },
      [],
    );
    await repo.insertBatch(
      {
        brand,
        batchId: "b".repeat(64),
        merkleRoot: "3".repeat(64),
        warrantyMonths: 12,
        productMetaHash: "4".repeat(64),
        unitCount: 1,
        recalled: true,
        recallReasonHash: "5".repeat(64),
        createdAt: new Date().toISOString(),
      },
      [],
    );

    // Active, valid warranty -> bumped
    await repo.upsertUnit({
      unitId: "1".repeat(64),
      brand,
      batchId: "a".repeat(64),
      owner,
      status: "Active",
      activatedAt: nowSec - 100,
      warrantyExpiry: nowSec + 86_400,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });
    // Expired warranty -> skipped
    await repo.upsertUnit({
      unitId: "2".repeat(64),
      brand,
      batchId: "a".repeat(64),
      owner,
      status: "Active",
      activatedAt: nowSec - 1000,
      warrantyExpiry: nowSec - 10,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });
    // Retired -> skipped
    await repo.upsertUnit({
      unitId: "3".repeat(64),
      brand,
      batchId: "a".repeat(64),
      owner,
      status: "Retired",
      activatedAt: nowSec - 100,
      warrantyExpiry: nowSec + 86_400,
      claimsUsed: 1,
      duplicateAttempts: 0,
      scanCount: 0,
    });

    let callIdx = 0;
    const mockSorobanTx = {
      relayContractCall: vi.fn(async () => {
        callIdx++;
        if (callIdx === 1) {
          throw new Error("Simulated RPC failure on first call");
        }
        return { txHash: "ok", ledger: 1, status: "SIMULATED_OFFLINE" as const };
      }),
    } as unknown as SorobanTransactionService;

    const worker = new TtlMaintenanceWorker({ config, repo, sorobanTx: mockSorobanTx });
    expect(worker.getLastReport()).toBeNull();

    const report = await worker.runSweep();
    expect(report.batchesChecked).toBe(2);
    expect(report.unitsChecked).toBe(3);
    // 1 active batch attempted (threw error -> 0 bumped), 1 active non-expired unit attempted (succeeded -> 1 bumped)
    expect(report.batchesBumped).toBe(0);
    expect(report.unitsBumped).toBe(1);
    expect(worker.getLastReport()).toEqual(report);
  });
});
