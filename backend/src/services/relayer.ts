import {
  FeeBumpTransaction,
  Keypair,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type pg from "pg";

export interface SponsorSpendStore {
  checkAndRecord(
    bucketKey: string,
    feeStroops: number,
    capStroops: number,
    windowMs: number,
    nowMs?: number,
  ): Promise<void>;
  pruneExpired(cutoffMs: number): Promise<number>;
}

export class InMemorySponsorSpendStore implements SponsorSpendStore {
  private readonly buckets = new Map<string, Array<{ ts: number; stroops: number }>>();

  async checkAndRecord(
    bucketKey: string,
    feeStroops: number,
    capStroops: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<void> {
    const cutoff = nowMs - windowMs;
    const recent = (this.buckets.get(bucketKey) ?? []).filter((entry) => entry.ts > cutoff);
    const spent = recent.reduce((acc, entry) => acc + entry.stroops, 0);
    if (spent + feeStroops > capStroops) {
      throw new Error("SponsorQuotaExceeded");
    }
    recent.push({ ts: nowMs, stroops: feeStroops });
    this.buckets.set(bucketKey, recent);
  }

  async pruneExpired(cutoffMs: number): Promise<number> {
    let removed = 0;
    for (const [key, entries] of this.buckets) {
      const kept = entries.filter((entry) => entry.ts > cutoffMs);
      removed += entries.length - kept.length;
      if (kept.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, kept);
      }
    }
    return removed;
  }
}

export class PostgresSponsorSpendStore implements SponsorSpendStore {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async checkAndRecord(
    bucketKey: string,
    feeStroops: number,
    capStroops: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<void> {
    const cutoff = nowMs - windowMs;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query(
        `SELECT COALESCE(SUM(stroops), 0) AS total
         FROM sponsor_spend
         WHERE bucket_key = $1 AND spent_at > $2`,
        [bucketKey, cutoff],
      );
      const spent = Number(res.rows[0]?.total ?? 0);
      if (spent + feeStroops > capStroops) {
        await client.query("COMMIT");
        throw new Error("SponsorQuotaExceeded");
      }
      await client.query(
        `INSERT INTO sponsor_spend (bucket_key, stroops, spent_at) VALUES ($1, $2, $3)`,
        [bucketKey, feeStroops, nowMs],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async pruneExpired(cutoffMs: number): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM sponsor_spend WHERE spent_at <= $1`,
      [cutoffMs],
    );
    return res.rowCount ?? 0;
  }
}

export interface SponsorQuotaOptions {
  maxStroopsPerUserWindow: number;
  maxStroopsPerIpWindow?: number;
  maxTxFeeStroops?: number;
  windowMs?: number;
}

export interface RelayerService {
  sponsorFeeBump(params: {
    innerTxXdr: string;
    callerAccount: string;
    callerIp: string;
  }): Promise<{ feeBumpTxXdr: string; hash: string; feeChargedStroops: number }>;
}

/**
 * Wraps user-signed Soroban contract invocations into sponsored FeeBumpTransactions
 * while enforcing strict per-user, per-IP, per-tx fee caps and contract-invocation checks.
 */
export class StellarFeeSponsorService implements RelayerService {
  private readonly sponsorKeypair: Keypair | null;
  private readonly networkPassphrase: string;
  private readonly maxStroopsPerUser: number;
  private readonly maxStroopsPerIp: number;
  private readonly maxTxFeeStroops: number;
  private readonly windowMs: number;
  private readonly spendStore: SponsorSpendStore;

  constructor(params: {
    sponsorSecret: string;
    networkPassphrase: string;
    quota: SponsorQuotaOptions;
    spendStore?: SponsorSpendStore;
  }) {
    this.sponsorKeypair =
      params.sponsorSecret &&
      params.sponsorSecret !== "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4"
        ? Keypair.fromSecret(params.sponsorSecret)
        : null;
    this.networkPassphrase = params.networkPassphrase;
    this.maxStroopsPerUser = params.quota.maxStroopsPerUserWindow;
    this.maxStroopsPerIp = params.quota.maxStroopsPerIpWindow ?? params.quota.maxStroopsPerUserWindow * 2;
    this.maxTxFeeStroops = params.quota.maxTxFeeStroops ?? 2_000_000;
    this.windowMs = params.quota.windowMs ?? 3_600_000;
    this.spendStore = params.spendStore ?? new InMemorySponsorSpendStore();
  }

  async sponsorFeeBump(params: {
    innerTxXdr: string;
    callerAccount: string;
    callerIp: string;
  }): Promise<{ feeBumpTxXdr: string; hash: string; feeChargedStroops: number }> {
    if (!this.sponsorKeypair) {
      throw new Error("SponsorNotConfigured");
    }

    const parsed = TransactionBuilder.fromXDR(params.innerTxXdr, this.networkPassphrase);
    if (parsed instanceof FeeBumpTransaction) {
      throw new Error("NestedFeeBumpNotAllowed");
    }
    const innerTx = parsed as Transaction;

    // Only sponsor Soroban contract invocations or ledger entry restorations (never XLM payments/drains).
    const op = innerTx.operations[0];
    if (!op || innerTx.operations.length !== 1) {
      throw new Error("UnsupportedOperationCount");
    }
    if (
      op.type !== "invokeHostFunction" &&
      op.type !== "restoreFootprint" &&
      op.type !== "extendFootprintTtl"
    ) {
      throw new Error("UnsupportedSponsoredOperation");
    }

    const innerFee = Number(innerTx.fee);
    const sponsoredFee = Math.max(innerFee + 1000, 10_000);
    if (sponsoredFee > this.maxTxFeeStroops) {
      throw new Error("FeeExceedsMaxAllowed");
    }

    await this.spendStore.checkAndRecord(
      `user:${params.callerAccount}`,
      sponsoredFee,
      this.maxStroopsPerUser,
      this.windowMs,
    );
    await this.spendStore.checkAndRecord(
      `ip:${params.callerIp}`,
      sponsoredFee,
      this.maxStroopsPerIp,
      this.windowMs,
    );

    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      this.sponsorKeypair,
      String(sponsoredFee),
      innerTx,
      this.networkPassphrase,
    );
    feeBump.sign(this.sponsorKeypair);

    // Validate XDR round-trip
    const envelopeXdr = feeBump.toEnvelope().toXDR("base64");
    xdr.TransactionEnvelope.fromXDR(envelopeXdr, "base64");

    return {
      feeBumpTxXdr: envelopeXdr,
      hash: Buffer.from(feeBump.hash()).toString("hex"),
      feeChargedStroops: sponsoredFee,
    };
  }
}
