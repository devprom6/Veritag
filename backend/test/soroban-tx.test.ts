import {
  Account,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import { SorobanRpcError, SorobanTransactionService } from "../src/services/soroban-tx.js";

const STRONG_JWT_SECRET = "j".repeat(32);
const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

function makeSimSuccess(): rpc.Api.SimulateTransactionResponse {
  const txData = new xdr.SorobanTransactionData({
    ext: new xdr.ExtensionPoint(0),
    resources: new xdr.SorobanResources({
      footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }),
      instructions: 1000,
      diskReadBytes: 0,
      writeBytes: 0,
    }),
    resourceFee: xdr.Int64.fromString("100"),
  });
  return {
    id: "sim-ok",
    latestLedger: 100,
    events: [],
    transactionData: new xdr.SorobanTransactionDataBuilder(txData),
    minResourceFee: "100",
    result: {
      auth: [],
      retval: xdr.ScVal.scvVoid(),
    },
    _parsed: true,
  } as unknown as rpc.Api.SimulateTransactionResponse;
}

describe("SorobanTransactionService error handling & concurrency (#252, #253)", () => {
  it("returns SIMULATED_OFFLINE only when liveRpcEnabled is false", async () => {
    const prevEnv = process.env.SOROBAN_LIVE_RPC;
    delete process.env.SOROBAN_LIVE_RPC;
    try {
      const config = loadConfig({ JWT_SECRET: STRONG_JWT_SECRET });
      const service = new SorobanTransactionService(config);
      const res = await service.relayContractCall({
        contractId: CONTRACT_ID,
        method: "verify_brand",
        args: [xdr.ScVal.scvBool(true)],
      });
      expect(res.status).toBe("SIMULATED_OFFLINE");
    } finally {
      if (prevEnv !== undefined) process.env.SOROBAN_LIVE_RPC = prevEnv;
    }
  });

  it("throws typed SorobanRpcError instead of swallowing live RPC failures", async () => {
    const admin = Keypair.random();
    const config = {
      ...loadConfig({ JWT_SECRET: STRONG_JWT_SECRET }),
      registryAdminSecret: admin.secret(),
    };

    const mockServer = {
      getAccount: vi.fn(async () => new Account(admin.publicKey(), "10")),
      simulateTransaction: vi.fn(async () => ({
        id: "sim-err",
        latestLedger: 100,
        error: "HostError: InvalidAction",
      })),
      sendTransaction: vi.fn(),
      getTransaction: vi.fn(),
    } as unknown as rpc.Server;

    const service = new SorobanTransactionService(config, mockServer, {
      retry: { maxRetries: 0 },
    });

    await expect(
      service.relayContractCall({
        contractId: CONTRACT_ID,
        method: "verify_brand",
        args: [xdr.ScVal.scvBool(true)],
        useAdminSigner: true,
      }),
    ).rejects.toMatchObject({
      name: "SorobanRpcError",
      code: "SIMULATION_FAILED",
    });
  });

  it("does not mutate DB on verify-domain when on-chain relay fails (returns 502/504)", async () => {
    const brand = Keypair.random();
    const admin = Keypair.random();
    const repo = new InMemoryRepository();
    const config = {
      ...loadConfig({ JWT_SECRET: STRONG_JWT_SECRET }),
      registryAdminSecret: admin.secret(),
    };

    const mockSorobanTx = {
      relayContractCall: vi.fn(async () => {
        throw new SorobanRpcError("TX_TIMEOUT", "SorobanTxTimeout:abc", { txHash: "abc" });
      }),
    } as unknown as SorobanTransactionService;

    const app = createApp({
      config,
      repo,
      sorobanTx: mockSorobanTx,
      tomlFetch: (async () =>
        new Response(`VERITAG_BRAND_ADDRESS="${brand.publicKey()}"\n`, {
          status: 200,
        })) as typeof fetch,
    });

    const chRes = await app.request("/v1/auth/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: brand.publicKey() }),
    });
    const ch = (await chRes.json()) as { nonce: string; message: string };
    const sig = brand.sign(Buffer.from(ch.message, "utf8")).toString("hex");
    const verAuth = await app.request("/v1/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nonce: ch.nonce, signature: sig }),
    });
    const { token } = (await verAuth.json()) as { token: string };

    await repo.upsertBrand({
      address: brand.publicKey(),
      admin: brand.publicKey(),
      domain: "example.com",
      verified: false,
      createdAt: new Date().toISOString(),
    });

    const res = await app.request("/v1/brands/verify-domain", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(504);
    const savedBrand = await repo.getBrand(brand.publicKey());
    expect(savedBrand?.verified).toBe(false);
  });

  it("serializes concurrent transactions from the same signer", async () => {
    const admin = Keypair.random();
    const config = {
      ...loadConfig({ JWT_SECRET: STRONG_JWT_SECRET }),
      registryAdminSecret: admin.secret(),
    };

    const events: string[] = [];
    let seq = 10;
    const mockServer = {
      getAccount: vi.fn(async () => {
        events.push(`getAccount:${seq}`);
        return new Account(admin.publicKey(), String(seq));
      }),
      simulateTransaction: vi.fn(async () => {
        events.push("simulate");
        await new Promise((r) => setTimeout(r, 15));
        return makeSimSuccess();
      }),
      sendTransaction: vi.fn(async () => {
        seq += 1;
        events.push(`send:${seq}`);
        return { status: "PENDING", hash: `tx-${seq}` };
      }),
      getTransaction: vi.fn(async (hash: string) => {
        events.push(`poll:${hash}`);
        return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 200 };
      }),
    } as unknown as rpc.Server;

    const service = new SorobanTransactionService(config, mockServer, {
      poll: { initialIntervalMs: 1, maxIntervalMs: 5, timeoutMs: 1000 },
    });

    const [r1, r2] = await Promise.all([
      service.relayContractCall({
        contractId: CONTRACT_ID,
        method: "op1",
        args: [],
        useAdminSigner: true,
      }),
      service.relayContractCall({
        contractId: CONTRACT_ID,
        method: "op2",
        args: [],
        useAdminSigner: true,
      }),
    ]);

    expect(r1.status).toBe("SUCCESS");
    expect(r2.status).toBe("SUCCESS");
    // Second getAccount must only happen after first poll completes
    expect(events).toEqual([
      "getAccount:10",
      "simulate",
      "send:11",
      "poll:tx-11",
      "getAccount:11",
      "simulate",
      "send:12",
      "poll:tx-12",
    ]);
  });

  it("re-simulates with a fresh sequence after ensureEntriesRestored", async () => {
    const admin = Keypair.random();
    const config = {
      ...loadConfig({ JWT_SECRET: STRONG_JWT_SECRET }),
      registryAdminSecret: admin.secret(),
    };

    const restorePreambleData = new xdr.SorobanTransactionData({
      ext: new xdr.ExtensionPoint(0),
      resources: new xdr.SorobanResources({
        footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }),
        instructions: 1000,
        diskReadBytes: 0,
        writeBytes: 0,
      }),
      resourceFee: xdr.Int64.fromString("100"),
    });

    let simCalls = 0;
    let getAccountCalls = 0;
    const mockServer = {
      getAccount: vi.fn(async () => {
        getAccountCalls += 1;
        return new Account(admin.publicKey(), String(100 + getAccountCalls));
      }),
      simulateTransaction: vi.fn(async () => {
        simCalls += 1;
        if (simCalls === 1) {
          return {
            id: "sim-restore",
            latestLedger: 100,
            restorePreamble: {
              minResourceFee: "500",
              transactionData: new xdr.SorobanTransactionDataBuilder(restorePreambleData),
            },
          };
        }
        return makeSimSuccess();
      }),
      sendTransaction: vi.fn(async () => ({ status: "PENDING", hash: "tx-hash" })),
      getTransaction: vi.fn(async () => ({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 300,
      })),
    } as unknown as rpc.Server;

    const service = new SorobanTransactionService(config, mockServer, {
      poll: { initialIntervalMs: 1, maxIntervalMs: 5, timeoutMs: 1000 },
    });

    const result = await service.relayContractCall({
      contractId: CONTRACT_ID,
      method: "bump_unit_ttl",
      args: [],
      useAdminSigner: true,
    });

    expect(result.status).toBe("SUCCESS");
    expect(simCalls).toBe(2);
    // 1 initial + 1 for restore + 1 fresh sequence after restore
    expect(getAccountCalls).toBe(3);
  });

  it("retries transient HTTP 429/503 RPC errors with bounded backoff", async () => {
    const admin = Keypair.random();
    const config = {
      ...loadConfig({ JWT_SECRET: STRONG_JWT_SECRET }),
      registryAdminSecret: admin.secret(),
    };

    let getAccountAttempts = 0;
    const mockServer = {
      getAccount: vi.fn(async () => {
        getAccountAttempts += 1;
        if (getAccountAttempts <= 2) {
          const err = new Error("HTTP 429 Too Many Requests");
          (err as unknown as { status: number }).status = 429;
          throw err;
        }
        return new Account(admin.publicKey(), "50");
      }),
      simulateTransaction: vi.fn(async () => makeSimSuccess()),
      sendTransaction: vi.fn(async () => ({ status: "PENDING", hash: "tx-retry" })),
      getTransaction: vi.fn(async () => ({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 400,
      })),
    } as unknown as rpc.Server;

    const service = new SorobanTransactionService(config, mockServer, {
      retry: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 },
      poll: { initialIntervalMs: 1, maxIntervalMs: 5, timeoutMs: 1000 },
    });

    const result = await service.relayContractCall({
      contractId: CONTRACT_ID,
      method: "verify_brand",
      args: [],
      useAdminSigner: true,
    });

    expect(result.status).toBe("SUCCESS");
    expect(getAccountAttempts).toBe(3);
  });
});
