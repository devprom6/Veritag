import { createServer, type Server } from "node:http";
import { AlertService } from "./alerts.js";
import type { ContractKind } from "./decoder.js";
import { IndexerPoller, RpcEventsProvider, type PoisonPillPolicy } from "./poller.js";
import {
  InMemoryDeadLetterSink,
  InMemoryIndexerWriter,
  PostgresDeadLetterSink,
  PostgresIndexerWriter,
  type IndexerWriter,
} from "./writer.js";

const rpcUrl = process.env.SOROBAN_RPC_URL ?? "https://soroban-testnet.stellar.org";
const registryContractId =
  process.env.REGISTRY_CONTRACT_ID ?? "CCOY35YSS7ICXGYOSZOF4QXZP5OG2MFSEFXZUYJEFUUXG5HHZ3ZUZQND";
const accountFactoryContractId = process.env.ACCOUNT_FACTORY_CONTRACT_ID;
const passkeyAccountContractIds = (process.env.PASSKEY_ACCOUNT_CONTRACT_IDS ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const extraContractIds = (process.env.INDEXER_CONTRACT_IDS ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

const contractKinds: Record<string, ContractKind> = {
  [registryContractId]: "registry",
};
if (accountFactoryContractId) {
  contractKinds[accountFactoryContractId] = "account_factory";
}
for (const id of passkeyAccountContractIds) {
  contractKinds[id] = "passkey_account";
}

const contractIds = Array.from(
  new Set([
    registryContractId,
    ...(accountFactoryContractId ? [accountFactoryContractId] : []),
    ...passkeyAccountContractIds,
    ...extraContractIds,
  ]),
);

const databaseUrl =
  process.env.DATABASE_URL ?? "postgres://veritag:veritag@localhost:5432/veritag";
const pollIntervalMs = Number(process.env.INDEXER_POLL_INTERVAL_MS ?? 5000);
const confirmationLedgers = Number(process.env.INDEXER_CONFIRMATION_LEDGERS ?? 2);
const healthPort = Number(process.env.INDEXER_HEALTH_PORT ?? process.env.PORT ?? 8080);
const maxAllowedLag = Number(process.env.MAX_ALLOWED_LAG ?? 50);

const useInMemoryDb = process.env.USE_IN_MEMORY_DB === "true";
const poisonPillPolicy: PoisonPillPolicy =
  process.env.INDEXER_POISON_PILL_POLICY === "fail-fast" ? "fail-fast" : "dead-letter";

const alertService = new AlertService();

const writer = useInMemoryDb
  ? new InMemoryIndexerWriter(alertService)
  : new PostgresIndexerWriter(databaseUrl, alertService);

const deadLetterSink = useInMemoryDb
  ? new InMemoryDeadLetterSink()
  : new PostgresDeadLetterSink(databaseUrl);

const provider = new RpcEventsProvider(rpcUrl);
const poller = new IndexerPoller({
  contractIds,
  contractKinds,
  provider,
  writer,
  deadLetterSink,
  poisonPillPolicy,
  confirmationLedgers,
});

export function parseCliArgs(argv: readonly string[]): {
  backfill: boolean;
  fromLedger?: number;
  toLedger?: number;
} {
  const backfill = argv.includes("--backfill");
  const fromIdx = argv.indexOf("--from");
  const toIdx = argv.indexOf("--to");
  const fromLedger =
    fromIdx !== -1 && argv[fromIdx + 1] ? Number(argv[fromIdx + 1]) : undefined;
  const toLedger = toIdx !== -1 && argv[toIdx + 1] ? Number(argv[toIdx + 1]) : undefined;
  return { backfill, fromLedger, toLedger };
}

/**
 * Creates a lightweight HTTP server exposing `GET /healthz` and `GET /metrics`
 * for container liveness/readiness checks and Prometheus scraping.
 */
export function createHealthServer(
  targetPoller: IndexerPoller,
  maxLag = maxAllowedLag,
): Server {
  return createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/healthz") {
      const health = targetPoller.getHealthStatus(maxLag);
      const statusCode = health.status === "healthy" ? 200 : 503;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: health.status,
          lag: health.lag,
          latestLedger: health.latestLedger,
          currentLedger: health.currentLedger,
          lastPollError: health.lastPollError,
          watchedContracts: health.watchedContracts,
        }),
      );
      return;
    }
    if (req.method === "GET" && urlPath === "/metrics") {
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(targetPoller.formatPrometheusMetrics(maxLag));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
}

/**
 * Sleeps for `ms` milliseconds, resolving immediately if `signal` aborts.
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RunIndexerLoopOptions {
  poller: IndexerPoller;
  pollIntervalMs: number;
  signal: AbortSignal;
  onPoll?: (stats: { fetched: number; applied: number; finalized: number }) => void;
  onError?: (err: unknown) => void;
}

/**
 * Runs the polling loop until `signal` is aborted, finishing any in-flight poll
 * cycle before exiting and cancelling any pending inter-poll sleep.
 */
export async function runIndexerLoop(options: RunIndexerLoopOptions): Promise<void> {
  const { poller: targetPoller, pollIntervalMs: intervalMs, signal, onPoll, onError } = options;
  while (!signal.aborted) {
    try {
      const stats = await targetPoller.pollOnce();
      onPoll?.(stats);
    } catch (err) {
      if (onError) {
        onError(err);
      } else {
        console.error("[indexer] poll cycle error:", err);
      }
    }
    if (signal.aborted) break;
    await abortableSleep(intervalMs, signal);
  }
}

/**
 * Gracefully closes the health HTTP server, database writer pool, and optional DLQ sink.
 */
export async function shutdown(resources: {
  healthServer?: Server;
  writer?: Pick<IndexerWriter, "close">;
  deadLetterSink?: { close?: () => Promise<void> };
}): Promise<void> {
  if (resources.healthServer) {
    await new Promise<void>((resolve) => {
      resources.healthServer!.close(() => resolve());
    });
  }
  if (resources.writer?.close) {
    await resources.writer.close();
  }
  if (resources.deadLetterSink?.close) {
    await resources.deadLetterSink.close();
  }
}

async function main(): Promise<void> {
  const hydratedAccounts = await poller.hydrateWatchedContracts();
  if (hydratedAccounts.length > 0) {
    console.log(
      `[indexer] Hydrated ${hydratedAccounts.length} passkey account contract(s) from storage`,
    );
  }

  const args = parseCliArgs(process.argv.slice(2));
  if (args.backfill) {
    try {
      if (!args.fromLedger || !args.toLedger) {
        console.error("Usage: veritag-indexer --backfill --from <startLedger> --to <endLedger>");
        process.exitCode = 1;
        return;
      }
      console.log(
        `[indexer] Running backfill for ${contractIds.join(", ")} from ledger ${args.fromLedger} to ${args.toLedger}...`,
      );
      const summary = await poller.backfillRange(args.fromLedger, args.toLedger);
      console.log(
        `[indexer] Backfill complete: pages=${summary.pages} fetched=${summary.fetched} applied=${summary.applied}`,
      );
    } finally {
      await shutdown({ writer, deadLetterSink });
    }
    return;
  }

  const controller = new AbortController();
  const onSignal = (sig: NodeJS.Signals) => {
    console.log(`[indexer] Received ${sig}, shutting down gracefully...`);
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const healthServer = createHealthServer(poller, maxAllowedLag);
  healthServer.listen(healthPort, () => {
    console.log(`[indexer] Healthcheck listening on :${healthPort}/healthz (MAX_ALLOWED_LAG=${maxAllowedLag})`);
  });

  console.log(`Veritag indexer started for contracts ${contractIds.join(", ")} via ${rpcUrl}`);
  try {
    await runIndexerLoop({
      poller,
      pollIntervalMs,
      signal: controller.signal,
      onPoll: (stats) => {
        if (stats.fetched > 0 || stats.finalized > 0) {
          console.log(
            `[indexer] fetched=${stats.fetched} applied=${stats.applied} finalized=${stats.finalized}`,
          );
        }
      },
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await shutdown({ healthServer, writer, deadLetterSink });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main();
}
