import { Hono } from "hono";
import { cors } from "hono/cors";
import { type BackendConfig, loadConfig } from "./config.js";
import { InMemoryRepository, type Repository } from "./db/repository.js";
import { createV1Router } from "./routes/api.js";
import { registerOpenApiRoutes } from "./routes/openapi.js";
import { AuthService, SlidingWindowRateLimiter } from "./services/auth.js";
import { createRequestLogger } from "./services/logger.js";
import { MetricsRegistry } from "./services/metrics.js";
import { type RelayerService, StellarFeeSponsorService } from "./services/relayer.js";
import { SorobanTransactionService } from "./services/soroban-tx.js";
import { ContentAddressedMemoryStorage, type ObjectStorageAdapter } from "./services/storage.js";
import { TtlMaintenanceWorker } from "./services/ttl-worker.js";

export interface CreateAppOptions {
  config?: BackendConfig;
  repo?: Repository;
  auth?: AuthService;
  rateLimiter?: SlidingWindowRateLimiter;
  storage?: ObjectStorageAdapter;
  relayer?: RelayerService;
  sorobanTx?: SorobanTransactionService;
  ttlWorker?: TtlMaintenanceWorker;
  metrics?: MetricsRegistry;
  checkSorobanHealth?: boolean;
  tomlFetch?: typeof fetch;
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const config = options.config ?? loadConfig();
  const repo = options.repo ?? new InMemoryRepository();
  const auth =
    options.auth ??
    new AuthService(config.jwtSecret, {
      appBaseUrl: config.appBaseUrl,
      allowRawP256Fallback: config.allowRawP256Fallback,
    });
  const rateLimiter =
    options.rateLimiter ?? new SlidingWindowRateLimiter(config.rateLimitPerMin, 60_000);
  const storage = options.storage ?? new ContentAddressedMemoryStorage(config.s3Bucket);
  const relayer =
    options.relayer ??
    new StellarFeeSponsorService({
      sponsorSecret: config.sponsorSecret,
      networkPassphrase: config.networkPassphrase,
      quota: {
        maxStroopsPerUserWindow: config.maxSponsorStroopsPerUserWindow,
      },
    });
  const sorobanTx = options.sorobanTx ?? new SorobanTransactionService(config);
  const metrics = options.metrics ?? new MetricsRegistry();
  const ttlWorker =
    options.ttlWorker ?? new TtlMaintenanceWorker({ config, repo, sorobanTx, metrics });

  const app = new Hono();

  app.use("*", createRequestLogger(metrics));

  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
      exposeHeaders: ["X-Request-Id"],
    }),
  );

  app.get("/health", (c) =>
    c.json({
      status: "ok",
      service: "veritag-backend",
      network: config.stellarNetwork,
      contractId: config.registryContractId,
      accountFactoryContractId: config.accountFactoryContractId,
    }),
  );

  app.get("/health/ready", async (c) => {
    const dbOk = repo.ping ? await repo.ping() : true;
    const shouldCheckSoroban = options.checkSorobanHealth ?? sorobanTx.isLiveRpcEnabled();
    const sorobanHealth = shouldCheckSoroban
      ? await sorobanTx.checkHealth()
      : { ok: true, status: "skipped" };

    const ready = dbOk && sorobanHealth.ok;
    return c.json(
      {
        status: ready ? "ready" : "not_ready",
        checks: {
          db: dbOk ? "ok" : "error",
          soroban: sorobanHealth.status,
        },
      },
      ready ? 200 : 503,
    );
  });

  app.get("/metrics", (c) => {
    c.header("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    return c.body(metrics.renderPrometheus(), 200);
  });

  const sep10Options = () => {
    let homeDomain = "veritag.local";
    try {
      homeDomain = new URL(config.appBaseUrl).host || homeDomain;
    } catch {
      // Fallback to default homeDomain when appBaseUrl is not a full URL
    }
    return {
      serverSecret: config.registryAdminSecret || config.sponsorSecret,
      networkPassphrase: config.networkPassphrase,
      homeDomain,
    };
  };

  app.get("/api/auth/sep10/challenge", (c) => {
    const account = c.req.query("account")?.trim() ?? "";
    if (!account) {
      return c.json({ error: "Missing required query parameter: account" }, 400);
    }
    try {
      const challenge = auth.createSep10Challenge(account, sep10Options());
      return c.json(challenge);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid account" }, 400);
    }
  });

  app.post("/api/auth/sep10/token", async (c) => {
    const payload = (await c.req.json().catch(() => null)) as
      | { transaction?: unknown; signedTxXdr?: unknown }
      | null;
    const signedTxXdr =
      typeof payload?.transaction === "string"
        ? payload.transaction
        : typeof payload?.signedTxXdr === "string"
          ? payload.signedTxXdr
          : "";
    if (!signedTxXdr) {
      return c.json({ error: "Missing signed SEP-10 transaction" }, 400);
    }
    try {
      const verified = auth.verifySep10Challenge(signedTxXdr, sep10Options());
      return c.json({
        token: auth.signToken(verified.account),
        account: verified.account,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid SEP-10 challenge" },
        401,
      );
    }
  });

  app.route(
    "/v1",
    createV1Router({
      config,
      repo,
      auth,
      rateLimiter,
      storage,
      relayer,
      sorobanTx,
      ttlWorker,
      metrics,
      tomlFetch: options.tomlFetch,
    }),
  );

  // OpenAPI JSON spec + Swagger UI
  registerOpenApiRoutes(app);

  return app;
}
