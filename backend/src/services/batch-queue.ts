import { randomUUID } from "node:crypto";
import type { BatchRecord, Repository } from "../db/repository.js";
import { buildProductionBatchAsync } from "./merkle.js";

export const BATCH_PROCESSING_QUEUE_NAME = "batch-processing-queue";

export interface BatchProcessingJobData {
  brandAddress: string;
  batchId: string;
  serialNumbers: string[];
  warrantyMonths: number;
}

export interface BatchQueueConnectionOptions {
  host: string;
  port: number;
  password?: string;
}

export class BatchProcessingQueueConfig {
  readonly queueName = BATCH_PROCESSING_QUEUE_NAME;
  readonly connection: BatchQueueConnectionOptions;

  constructor(connection?: Partial<BatchQueueConnectionOptions>) {
    this.connection = {
      host: connection?.host ?? process.env.REDIS_HOST ?? "127.0.0.1",
      port: connection?.port ?? Number(process.env.REDIS_PORT ?? 6379),
      password: connection?.password ?? process.env.REDIS_PASSWORD,
    };
  }
}

export type BatchJobStatus = "queued" | "processing" | "completed" | "failed";

export interface BatchJobInput {
  brand: string;
  batchCode: string;
  warrantyMonths: number;
  productMeta: string | Record<string, unknown>;
  count?: number;
  serials?: string[];
  encryptionKeySecret: string;
  registryContractId: string;
  sponsoredTxHash?: string;
}

export interface BatchCommitContractCall {
  contractId: string;
  method: "commit_batch";
  args: {
    brand: string;
    batch_id: string;
    merkle_root: string;
    warranty_months: number;
    product_meta_hash: string;
    unit_count: number;
    expires_at: null;
    metadata_cid: null;
    warranty_transfer_policy: "Full";
  };
}

export interface BatchJobResult {
  batch: BatchRecord;
  sponsoredTxHash?: string;
  contractCall: BatchCommitContractCall;
}

export interface BatchJobRecord {
  jobId: string;
  brand: string;
  status: BatchJobStatus;
  progress: number;
  result?: BatchJobResult;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export function buildCommitBatchContractCall(
  registryContractId: string,
  batch: BatchRecord,
): BatchCommitContractCall {
  return {
    contractId: registryContractId,
    method: "commit_batch",
    args: {
      brand: batch.brand,
      batch_id: batch.batchId,
      merkle_root: batch.merkleRoot,
      warranty_months: batch.warrantyMonths,
      product_meta_hash: batch.productMetaHash,
      unit_count: batch.unitCount,
      expires_at: null,
      metadata_cid: null,
      warranty_transfer_policy: "Full",
    },
  };
}

interface BullMqQueueLike {
  add(name: string, data: unknown, opts?: { jobId?: string }): Promise<unknown>;
  close(): Promise<void>;
}

interface BullMqWorkerLike {
  close(): Promise<void>;
}

export interface BatchJobQueueOptions {
  repo: Repository;
  queueConfig?: BatchProcessingQueueConfig;
  useBullMq?: boolean;
}

/**
 * Asynchronous batch creation queue & worker.
 * Runs an in-process async worker by default, or delegates to Redis/BullMQ
 * when `useBullMq` is enabled (using `BatchProcessingQueueConfig`).
 */
export class BatchJobQueue {
  private readonly repo: Repository;
  private readonly queueConfig: BatchProcessingQueueConfig;
  private readonly useBullMq: boolean;
  private readonly jobs = new Map<string, BatchJobRecord>();
  private bullQueue: BullMqQueueLike | null = null;
  private bullWorker: BullMqWorkerLike | null = null;
  private bullInitPromise: Promise<boolean> | null = null;

  constructor(options: BatchJobQueueOptions) {
    this.repo = options.repo;
    this.queueConfig = options.queueConfig ?? new BatchProcessingQueueConfig();
    this.useBullMq = options.useBullMq ?? false;
  }

  private async ensureBullMq(): Promise<boolean> {
    if (!this.useBullMq) return false;
    if (this.bullQueue && this.bullWorker) return true;
    if (!this.bullInitPromise) {
      this.bullInitPromise = (async () => {
        try {
          const dynamicImport = new Function("m", "return import(m)") as (
            m: string,
          ) => Promise<Record<string, unknown>>;
          const bullmq = await dynamicImport("bullmq");
          const QueueCtor = bullmq.Queue as new (
            name: string,
            opts: { connection: BatchQueueConnectionOptions },
          ) => BullMqQueueLike;
          const WorkerCtor = bullmq.Worker as new (
            name: string,
            processor: (job: { id?: string; data: { jobId: string; input: BatchJobInput } }) => Promise<void>,
            opts: { connection: BatchQueueConnectionOptions },
          ) => BullMqWorkerLike;

          this.bullQueue = new QueueCtor(this.queueConfig.queueName, {
            connection: this.queueConfig.connection,
          });
          this.bullWorker = new WorkerCtor(
            this.queueConfig.queueName,
            async (bullJob) => {
              await this.executeJob(bullJob.data.jobId, bullJob.data.input);
            },
            { connection: this.queueConfig.connection },
          );
          return true;
        } catch {
          return false;
        }
      })();
    }
    return this.bullInitPromise;
  }

  async enqueue(input: BatchJobInput): Promise<BatchJobRecord> {
    const now = new Date().toISOString();
    const job: BatchJobRecord = {
      jobId: randomUUID(),
      brand: input.brand,
      status: "queued",
      progress: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(job.jobId, job);

    const bullReady = await this.ensureBullMq();
    if (bullReady && this.bullQueue) {
      await this.bullQueue.add(
        "create-batch",
        { jobId: job.jobId, input },
        { jobId: job.jobId },
      );
    } else {
      setImmediate(() => {
        void this.executeJob(job.jobId, input);
      });
    }

    return { ...job };
  }

  async getJob(jobId: string): Promise<BatchJobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      ...job,
      ...(job.result
        ? {
            result: {
              ...job.result,
              batch: { ...job.result.batch },
              contractCall: {
                ...job.result.contractCall,
                args: { ...job.result.contractCall.args },
              },
            },
          }
        : {}),
    };
  }

  private updateJob(jobId: string, patch: Partial<BatchJobRecord>): void {
    const existing = this.jobs.get(jobId);
    if (!existing) return;
    this.jobs.set(jobId, {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
  }

  private async executeJob(jobId: string, input: BatchJobInput): Promise<void> {
    this.updateJob(jobId, { status: "processing", progress: 5 });
    try {
      const built = await buildProductionBatchAsync(
        {
          brand: input.brand,
          batchCode: input.batchCode,
          warrantyMonths: input.warrantyMonths,
          productMeta: input.productMeta,
          count: input.count,
          serials: input.serials,
          encryptionKeySecret: input.encryptionKeySecret,
        },
        (percent) => {
          this.updateJob(jobId, {
            status: "processing",
            progress: Math.max(5, Math.min(90, percent)),
          });
        },
      );

      await this.repo.insertBatch(built.batch, built.units);

      const result: BatchJobResult = {
        batch: built.batch,
        ...(input.sponsoredTxHash ? { sponsoredTxHash: input.sponsoredTxHash } : {}),
        contractCall: buildCommitBatchContractCall(input.registryContractId, built.batch),
      };

      this.updateJob(jobId, {
        status: "completed",
        progress: 100,
        result,
      });
    } catch (err) {
      this.updateJob(jobId, {
        status: "failed",
        error: err instanceof Error ? err.message : "BatchCreationFailed",
      });
    }
  }

  async close(): Promise<void> {
    await Promise.all([
      this.bullWorker?.close(),
      this.bullQueue?.close(),
    ]);
  }
}
