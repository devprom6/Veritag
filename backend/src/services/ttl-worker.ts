import { Address, xdr } from "@stellar/stellar-sdk";
import { hexToBytes32 } from "@veritag/sdk";
import type { BackendConfig } from "../config.js";
import type { Repository } from "../db/repository.js";
import { logger } from "./logger.js";
import type { MetricsRegistry } from "./metrics.js";
import type { SorobanTransactionService } from "./soroban-tx.js";

export interface TtlSweepReport {
  batchesChecked: number;
  unitsChecked: number;
  batchesBumped: number;
  unitsBumped: number;
  skipped: number;
  errors: number;
  durationMs: number;
  lastSweepAt: string;
}

const DEFAULT_MIN_BUMP_INTERVAL_MS = 86_400_000; // 24 hours
const DEFAULT_RPC_PACE_DELAY_MS = 25;

/**
 * Background and on-demand worker that extends Soroban persistent storage TTLs
 * for active batches (`bump_batch_ttl`) and active units (`bump_unit_ttl`).
 */
export class TtlMaintenanceWorker {
  private readonly config: BackendConfig;
  private readonly repo: Repository;
  private readonly sorobanTx: SorobanTransactionService;
  private readonly minBumpIntervalMs: number;
  private readonly rpcPaceDelayMs: number;
  private readonly now: () => number;
  private readonly metrics?: MetricsRegistry;
  private readonly lastBumpedAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private lastReport: TtlSweepReport | null = null;
  private inFlightSweep: Promise<TtlSweepReport> | null = null;

  constructor(params: {
    config: BackendConfig;
    repo: Repository;
    sorobanTx: SorobanTransactionService;
    minBumpIntervalMs?: number;
    rpcPaceDelayMs?: number;
    now?: () => number;
    metrics?: MetricsRegistry;
  }) {
    this.config = params.config;
    this.repo = params.repo;
    this.sorobanTx = params.sorobanTx;
    this.minBumpIntervalMs = params.minBumpIntervalMs ?? DEFAULT_MIN_BUMP_INTERVAL_MS;
    this.rpcPaceDelayMs = params.rpcPaceDelayMs ?? DEFAULT_RPC_PACE_DELAY_MS;
    this.now = params.now ?? Date.now;
    this.metrics = params.metrics;
  }

  getLastReport(): TtlSweepReport | null {
    return this.lastReport;
  }

  async runSweep(): Promise<TtlSweepReport> {
    if (this.inFlightSweep) {
      return this.inFlightSweep;
    }
    this.inFlightSweep = this.executeSweep().finally(() => {
      this.inFlightSweep = null;
    });
    return this.inFlightSweep;
  }

  private async paceRpc(): Promise<void> {
    if (this.rpcPaceDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.rpcPaceDelayMs));
    }
  }

  private async executeSweep(): Promise<TtlSweepReport> {
    const startedAt = this.now();
    const [batches, units] = await Promise.all([
      this.repo.listAllBatches(),
      this.repo.listAllUnits(),
    ]);

    let batchesBumped = 0;
    let unitsBumped = 0;
    let skipped = 0;
    let errors = 0;

    for (const batch of batches) {
      if (batch.recalled) continue;
      const key = `batch:${batch.brand}:${batch.batchId}`;
      const lastBumped = this.lastBumpedAt.get(key);
      if (lastBumped !== undefined && this.now() - lastBumped < this.minBumpIntervalMs) {
        skipped++;
        continue;
      }
      try {
        await this.sorobanTx.relayContractCall({
          contractId: this.config.registryContractId,
          method: "bump_batch_ttl",
          args: [
            Address.fromString(batch.brand).toScVal(),
            xdr.ScVal.scvBytes(hexToBytes32(batch.batchId)),
          ],
        });
        this.lastBumpedAt.set(key, this.now());
        batchesBumped++;
      } catch (err) {
        errors++;
        logger.warn({ err, batchId: batch.batchId, brand: batch.brand }, "Failed to bump batch TTL");
      }
      await this.paceRpc();
    }

    const nowSec = Math.floor(this.now() / 1000);
    for (const unit of units) {
      if (unit.status !== "Active" || unit.warrantyExpiry < nowSec) continue;
      const key = `unit:${unit.unitId}`;
      const lastBumped = this.lastBumpedAt.get(key);
      if (lastBumped !== undefined && this.now() - lastBumped < this.minBumpIntervalMs) {
        skipped++;
        continue;
      }
      try {
        await this.sorobanTx.relayContractCall({
          contractId: this.config.registryContractId,
          method: "bump_unit_ttl",
          args: [xdr.ScVal.scvBytes(hexToBytes32(unit.unitId))],
        });
        this.lastBumpedAt.set(key, this.now());
        unitsBumped++;
      } catch (err) {
        errors++;
        logger.warn({ err, unitId: unit.unitId }, "Failed to bump unit TTL");
      }
      await this.paceRpc();
    }

    const report: TtlSweepReport = {
      batchesChecked,
      unitsChecked,
      batchesBumped,
      unitsBumped,
      skipped,
      errors,
      durationMs: Math.max(0, this.now() - startedAt),
      lastSweepAt: new Date(this.now()).toISOString(),
    };
    this.lastReport = report;
    this.metrics?.recordTtlSweep(report);
    return report;
  }

  start(intervalMs = 3_600_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runSweep();
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
