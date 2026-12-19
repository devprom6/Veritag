import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import {
  BATCH_PROCESSING_QUEUE_NAME,
  BatchJobQueue,
  BatchProcessingQueueConfig,
} from "../src/services/batch-queue.js";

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

async function waitForJobCompletion(
  app: ReturnType<typeof createApp>,
  statusUrl: string,
  token: string,
) {
  for (let i = 0; i < 100; i++) {
    const res = await app.request(statusUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      jobId: string;
      status: string;
      progress: number;
      result?: { batch: { batchId: string; unitCount: number }; contractCall: { method: string } };
      error?: string;
    };
    if (body.status === "completed" || body.status === "failed") {
      return body;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for batch job completion");
}

describe("BatchJobQueue & async batch endpoints (#255)", () => {
  it("provides BatchProcessingQueueConfig defaults and processes jobs via BatchJobQueue", async () => {
    const queueConfig = new BatchProcessingQueueConfig();
    expect(queueConfig.queueName).toBe(BATCH_PROCESSING_QUEUE_NAME);
    expect(queueConfig.connection.host).toBeDefined();

    const repo = new InMemoryRepository();
    const queue = new BatchJobQueue({ repo, queueConfig });
    const brandKp = Keypair.random();

    const queued = await queue.enqueue({
      brand: brandKp.publicKey(),
      batchCode: "Q-BATCH-1",
      warrantyMonths: 12,
      productMeta: { model: "QueueWatch" },
      count: 10,
      encryptionKeySecret: "test-enc-key",
      registryContractId: "C".repeat(56),
    });

    expect(queued.status).toBe("queued");
    expect(queued.progress).toBe(0);

    for (let i = 0; i < 50; i++) {
      const current = await queue.getJob(queued.jobId);
      if (current?.status === "completed") {
        expect(current.progress).toBe(100);
        expect(current.result?.batch.unitCount).toBe(10);
        expect(current.result?.contractCall.method).toBe("commit_batch");
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("BatchJobQueue did not complete in time");
  });

  it("handles ?async=true and auto-async when count > 1000 with brand-authenticated status endpoint", async () => {
    const brandKp = Keypair.random();
    const otherKp = Keypair.random();
    const config = {
      ...loadConfig({}),
      jwtSecret: "test-batch-queue-secret",
    };
    const repo = new InMemoryRepository();
    const app = createApp({ config, repo });

    await repo.upsertBrand({
      address: brandKp.publicKey(),
      admin: brandKp.publicKey(),
      domain: "async-brand.example",
      verified: true,
      createdAt: new Date().toISOString(),
    });

    const brandToken = await authenticateKeypair(app, brandKp);
    const otherToken = await authenticateKeypair(app, otherKp);

    // 1. Explicit ?async=true
    const asyncRes = await app.request("/v1/brands/batches?async=true", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${brandToken}`,
      },
      body: JSON.stringify({
        batchCode: "ASYNC-LOT-1",
        warrantyMonths: 24,
        productMeta: { model: "AsyncTitan" },
        count: 5,
      }),
    });
    expect(asyncRes.status).toBe(202);
    const queuedBody = (await asyncRes.json()) as {
      jobId: string;
      status: string;
      statusUrl: string;
    };
    expect(queuedBody.status).toBe("queued");
    expect(queuedBody.statusUrl).toBe(`/v1/brands/batches/jobs/${queuedBody.jobId}`);

    // Unauthenticated & cross-brand access checks
    const unauthRes = await app.request(queuedBody.statusUrl);
    expect(unauthRes.status).toBe(401);

    const forbiddenRes = await app.request(queuedBody.statusUrl, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(forbiddenRes.status).toBe(403);

    const missingRes = await app.request("/v1/brands/batches/jobs/nonexistent-job-id", {
      headers: { Authorization: `Bearer ${brandToken}` },
    });
    expect(missingRes.status).toBe(404);

    const completed = await waitForJobCompletion(app, queuedBody.statusUrl, brandToken);
    expect(completed.status).toBe("completed");
    expect(completed.progress).toBe(100);
    expect(completed.result?.batch.unitCount).toBe(5);
    expect(completed.result?.contractCall.method).toBe("commit_batch");

    // 2. Auto-async when count > 1000
    const largeRes = await app.request("/v1/brands/batches", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${brandToken}`,
      },
      body: JSON.stringify({
        batchCode: "LARGE-LOT-1",
        warrantyMonths: 12,
        productMeta: { model: "LargeTitan" },
        count: 1001,
      }),
    });
    expect(largeRes.status).toBe(202);
    const largeQueued = (await largeRes.json()) as {
      jobId: string;
      status: string;
      statusUrl: string;
    };
    expect(largeQueued.status).toBe("queued");

    const largeCompleted = await waitForJobCompletion(app, largeQueued.statusUrl, brandToken);
    expect(largeCompleted.status).toBe("completed");
    expect(largeCompleted.result?.batch.unitCount).toBe(1001);
  });
});
