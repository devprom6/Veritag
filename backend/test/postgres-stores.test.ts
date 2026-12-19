import { Account, Contract, Keypair, Networks, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import {
  AuthService,
  PostgresChallengeStore,
  PostgresRateLimitStore,
  SlidingWindowRateLimiter,
} from "../src/services/auth.js";
import { PostgresSponsorSpendStore, StellarFeeSponsorService } from "../src/services/relayer.js";

const JWT_SECRET = "j".repeat(32);

function createMockPgPool() {
  const authChallenges = new Map<
    string,
    { nonce: string; account: string; message: string; expires_at: number }
  >();
  const rateLimitHits: Array<{ bucket_key: string; hit_at: number }> = [];
  const sponsorSpend: Array<{ bucket_key: string; stroops: number; spent_at: number }> = [];

  const runQuery = async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }

    if (normalized.startsWith("INSERT INTO auth_challenges")) {
      const [nonce, account, message, expiresAt] = params as [string, string, string, number];
      authChallenges.set(nonce, { nonce, account, message, expires_at: expiresAt });
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith("SELECT nonce, account, message, expires_at FROM auth_challenges")) {
      const [nonce] = params as [string];
      const row = authChallenges.get(nonce);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (normalized.startsWith("DELETE FROM auth_challenges WHERE nonce = $1")) {
      const [nonce] = params as [string];
      const row = authChallenges.get(nonce);
      if (row) authChallenges.delete(nonce);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (normalized.startsWith("DELETE FROM auth_challenges WHERE expires_at < $1")) {
      const [nowSec] = params as [number];
      let removed = 0;
      for (const [k, v] of authChallenges) {
        if (v.expires_at < nowSec) {
          authChallenges.delete(k);
          removed++;
        }
      }
      return { rows: [], rowCount: removed };
    }

    if (normalized.startsWith("SELECT hit_at FROM rate_limit_hits")) {
      const [key, cutoff] = params as [string, number];
      const rows = rateLimitHits
        .filter((r) => r.bucket_key === key && r.hit_at > cutoff)
        .sort((a, b) => a.hit_at - b.hit_at)
        .map((r) => ({ hit_at: r.hit_at }));
      return { rows, rowCount: rows.length };
    }
    if (normalized.startsWith("INSERT INTO rate_limit_hits")) {
      const [key, hitAt] = params as [string, number];
      rateLimitHits.push({ bucket_key: key, hit_at: hitAt });
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith("DELETE FROM rate_limit_hits WHERE hit_at <= $1")) {
      const [cutoff] = params as [number];
      const before = rateLimitHits.length;
      for (let i = rateLimitHits.length - 1; i >= 0; i--) {
        if (rateLimitHits[i]!.hit_at <= cutoff) rateLimitHits.splice(i, 1);
      }
      return { rows: [], rowCount: before - rateLimitHits.length };
    }

    if (normalized.startsWith("SELECT COALESCE(SUM(stroops), 0) AS total FROM sponsor_spend")) {
      const [key, cutoff] = params as [string, number];
      const total = sponsorSpend
        .filter((r) => r.bucket_key === key && r.spent_at > cutoff)
        .reduce((acc, r) => acc + r.stroops, 0);
      return { rows: [{ total }], rowCount: 1 };
    }
    if (normalized.startsWith("INSERT INTO sponsor_spend")) {
      const [key, stroops, spentAt] = params as [string, number, number];
      sponsorSpend.push({ bucket_key: key, stroops, spent_at: spentAt });
      return { rows: [], rowCount: 1 };
    }
    if (normalized.startsWith("DELETE FROM sponsor_spend WHERE spent_at <= $1")) {
      const [cutoff] = params as [number];
      const before = sponsorSpend.length;
      for (let i = sponsorSpend.length - 1; i >= 0; i--) {
        if (sponsorSpend[i]!.spent_at <= cutoff) sponsorSpend.splice(i, 1);
      }
      return { rows: [], rowCount: before - sponsorSpend.length };
    }

    throw new Error(`Unexpected SQL in mock pool: ${normalized}`);
  };

  const pool = {
    query: runQuery,
    connect: async () => ({
      query: runQuery,
      release: () => {},
    }),
  } as unknown as pg.Pool;

  return { pool, authChallenges, rateLimitHits, sponsorSpend };
}

describe("PostgreSQL-backed stores (#251)", () => {
  it("enforces single-use challenge consumption across two AuthService instances", async () => {
    const { pool } = createMockPgPool();
    const storeA = new PostgresChallengeStore(pool);
    const storeB = new PostgresChallengeStore(pool);

    const authA = new AuthService(JWT_SECRET, { challengeStore: storeA });
    const authB = new AuthService(JWT_SECRET, { challengeStore: storeB });

    const user = Keypair.random();
    const challenge = await authA.createChallenge(user.publicKey(), 300);
    const sigHex = user.sign(Buffer.from(challenge.message, "utf8")).toString("hex");

    // Instance B verifies and consumes the challenge created by Instance A
    const token = await authB.verifyChallenge(challenge.nonce, sigHex);
    expect(authB.verifyToken(token).sub).toBe(user.publicKey());

    // Replay on Instance A must fail because the challenge was atomically deleted
    await expect(authA.verifyChallenge(challenge.nonce, sigHex)).rejects.toThrow(
      "ChallengeNotFound",
    );
  });

  it("enforces rate limits across two SlidingWindowRateLimiter instances", async () => {
    const { pool } = createMockPgPool();
    const limiterA = new SlidingWindowRateLimiter(2, 60_000, new PostgresRateLimitStore(pool));
    const limiterB = new SlidingWindowRateLimiter(2, 60_000, new PostgresRateLimitStore(pool));

    const now = 1_700_000_000_000;
    expect((await limiterA.check("write:user1", now)).allowed).toBe(true);
    expect((await limiterB.check("write:user1", now + 100)).allowed).toBe(true);
    expect((await limiterA.check("write:user1", now + 200)).allowed).toBe(false);
  });

  it("enforces sponsor spend quota across two StellarFeeSponsorService instances", async () => {
    const { pool } = createMockPgPool();
    const sponsor = Keypair.random();
    const user = Keypair.random();
    const contractId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

    const relayerA = new StellarFeeSponsorService({
      sponsorSecret: sponsor.secret(),
      networkPassphrase: Networks.TESTNET,
      quota: { maxStroopsPerUserWindow: 15_000 },
      spendStore: new PostgresSponsorSpendStore(pool),
    });
    const relayerB = new StellarFeeSponsorService({
      sponsorSecret: sponsor.secret(),
      networkPassphrase: Networks.TESTNET,
      quota: { maxStroopsPerUserWindow: 15_000 },
      spendStore: new PostgresSponsorSpendStore(pool),
    });

    const buildInnerTx = () => {
      const tx = new TransactionBuilder(new Account(user.publicKey(), "1"), {
        fee: "100",
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(new Contract(contractId).call("ping", xdr.ScVal.scvVoid()))
        .setTimeout(30)
        .build();
      tx.sign(user);
      return tx.toXDR();
    };

    // First call via relayerA spends 10,000 stroops (min sponsored fee)
    const res1 = await relayerA.sponsorFeeBump({
      innerTxXdr: buildInnerTx(),
      callerAccount: user.publicKey(),
      callerIp: "10.0.0.1",
    });
    expect(res1.feeChargedStroops).toBe(10_000);

    // Second call via relayerB would bring total to 20,000 > 15,000 cap
    await expect(
      relayerB.sponsorFeeBump({
        innerTxXdr: buildInnerTx(),
        callerAccount: user.publicKey(),
        callerIp: "10.0.0.1",
      }),
    ).rejects.toThrow("SponsorQuotaExceeded");
  });
});
