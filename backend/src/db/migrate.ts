import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadConfig } from "../config.js";

export interface MigrationResult {
  version: string;
  checksum: string;
  applied: boolean;
  migrations?: Array<{
    version: string;
    checksum: string;
    applied: boolean;
  }>;
}

export interface MigrationStatusEntry {
  version: string;
  checksum: string;
  status: "applied" | "pending" | "drifted";
  appliedAt: string | null;
}

export function resolveDefaultMigrationsDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return join(currentDir, "migrations");
}

export function resolveDefaultSchemaPath(): string {
  return join(resolveDefaultMigrationsDir(), "001_initial_schema.sql");
}

interface MigrationFile {
  version: string;
  sql: string;
  checksum: string;
}

function loadMigrationFiles(migrationsDirOrFile: string): MigrationFile[] {
  const stats = statSync(migrationsDirOrFile);
  const files = stats.isDirectory()
    ? readdirSync(migrationsDirOrFile)
        .filter((name) => name.endsWith(".sql"))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((name) => join(migrationsDirOrFile, name))
    : [migrationsDirOrFile];

  if (files.length === 0) {
    throw new Error(`No .sql migration files found in ${migrationsDirOrFile}`);
  }

  return files.map((filePath) => {
    const sql = readFileSync(filePath, "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const version = basename(filePath, ".sql");
    return { version, sql, checksum };
  });
}

/**
 * Applies ordered `.sql` migrations from `src/db/migrations/` idempotently inside a
 * PostgreSQL transaction, recording each version + SHA-256 checksum in `schema_migrations`
 * and failing if an already-applied migration's checksum has drifted.
 */
export async function runDatabaseMigrations(
  databaseUrlOrPool: string | pg.Pool,
  migrationsDirOrFile = resolveDefaultMigrationsDir(),
): Promise<MigrationResult> {
  const ownsPool = typeof databaseUrlOrPool === "string";
  const pool = ownsPool ? new pg.Pool({ connectionString: databaseUrlOrPool }) : databaseUrlOrPool;

  const migrationFiles = loadMigrationFiles(migrationsDirOrFile);
  const results: Array<{ version: string; checksum: string; applied: boolean }> = [];

  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           version TEXT PRIMARY KEY,
           checksum TEXT NOT NULL,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`,
      );

      for (const migration of migrationFiles) {
        const existing = await client.query(
          `SELECT checksum FROM schema_migrations WHERE version = $1`,
          [migration.version],
        );
        const existingChecksum = existing.rows[0]?.checksum
          ? String(existing.rows[0].checksum)
          : null;

        if (existingChecksum !== null) {
          if (existingChecksum !== migration.checksum) {
            throw new Error(
              `Migration checksum drift detected for ${migration.version}: expected ${existingChecksum}, got ${migration.checksum}`,
            );
          }
          results.push({
            version: migration.version,
            checksum: migration.checksum,
            applied: false,
          });
          continue;
        }

        await client.query(migration.sql);
        await client.query(
          `INSERT INTO schema_migrations (version, checksum, applied_at)
           VALUES ($1, $2, NOW())`,
          [migration.version, migration.checksum],
        );
        results.push({
          version: migration.version,
          checksum: migration.checksum,
          applied: true,
        });
      }

      await client.query("COMMIT");

      const last = results[results.length - 1]!;
      return {
        version: last.version,
        checksum: last.checksum,
        applied: results.some((r) => r.applied),
        migrations: results,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } finally {
    if (ownsPool) {
      await pool.end();
    }
  }
}

/**
 * Inspects `schema_migrations` against the local migrations directory and returns
 * the status (`applied`, `pending`, or `drifted`) of each migration.
 */
export async function getMigrationStatus(
  databaseUrlOrPool: string | pg.Pool,
  migrationsDirOrFile = resolveDefaultMigrationsDir(),
): Promise<MigrationStatusEntry[]> {
  const ownsPool = typeof databaseUrlOrPool === "string";
  const pool = ownsPool ? new pg.Pool({ connectionString: databaseUrlOrPool }) : databaseUrlOrPool;
  const migrationFiles = loadMigrationFiles(migrationsDirOrFile);

  try {
    const appliedMap = new Map<string, { checksum: string; appliedAt: string | null }>();
    try {
      const res = await pool.query(
        `SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC`,
      );
      for (const row of res.rows) {
        appliedMap.set(String(row.version), {
          checksum: String(row.checksum),
          appliedAt: row.applied_at ? new Date(row.applied_at).toISOString() : null,
        });
      }
    } catch (err) {
      // schema_migrations may not exist yet on a fresh database (PostgreSQL 42P01)
      const pgCode = (err as { code?: string }).code;
      if (pgCode !== "42P01") {
        throw err;
      }
    }

    return migrationFiles.map((m) => {
      const applied = appliedMap.get(m.version);
      if (!applied) {
        return {
          version: m.version,
          checksum: m.checksum,
          status: "pending",
          appliedAt: null,
        };
      }
      return {
        version: m.version,
        checksum: m.checksum,
        status: applied.checksum === m.checksum ? "applied" : "drifted",
        appliedAt: applied.appliedAt,
      };
    });
  } finally {
    if (ownsPool) {
      await pool.end();
    }
  }
}

export const LEDGER_PARTITION_SIZE = 100_000;
const PARTITIONED_TABLES = ["raw_events", "unit_transfers"] as const;
const DEFAULT_VACUUM_TABLES = ["raw_events", "unit_transfers", "unit_events"] as const;

export function formatPartitionName(tableName: string, startLedger: number): string {
  if (!/^[a-z_]+$/.test(tableName)) {
    throw new Error(`Invalid partitioned table name: ${tableName}`);
  }
  return `${tableName}_p${startLedger}`;
}

/**
 * Ensures range partitions of `partitionSize` ledgers exist for `raw_events` and
 * `unit_transfers` covering `currentLedger` plus `lookaheadPartitions` future ranges.
 */
export async function ensureLedgerPartitions(
  databaseUrlOrPool: string | pg.Pool,
  currentLedger: number,
  lookaheadPartitions = 2,
  partitionSize = LEDGER_PARTITION_SIZE,
): Promise<string[]> {
  if (currentLedger < 0 || partitionSize <= 0) {
    throw new Error("Invalid ledger or partitionSize");
  }
  const ownsPool = typeof databaseUrlOrPool === "string";
  const pool = ownsPool ? new pg.Pool({ connectionString: databaseUrlOrPool }) : databaseUrlOrPool;
  const created: string[] = [];

  try {
    const baseBucket = Math.floor(currentLedger / partitionSize) * partitionSize;
    for (let i = 0; i <= lookaheadPartitions; i++) {
      const start = baseBucket + i * partitionSize;
      const end = start + partitionSize;
      for (const tableName of PARTITIONED_TABLES) {
        const partName = formatPartitionName(tableName, start);
        await pool.query(
          `CREATE TABLE IF NOT EXISTS ${partName} PARTITION OF ${tableName} FOR VALUES FROM (${start}) TO (${end})`,
        );
        created.push(partName);
      }
    }
    return created;
  } finally {
    if (ownsPool) {
      await pool.end();
    }
  }
}

/**
 * Runs `VACUUM ANALYZE` on high-volume event tables outside of a transaction block.
 */
export async function runVacuumAnalyze(
  databaseUrlOrPool: string | pg.Pool,
  tables: readonly string[] = DEFAULT_VACUUM_TABLES,
): Promise<void> {
  const ownsPool = typeof databaseUrlOrPool === "string";
  const pool = ownsPool ? new pg.Pool({ connectionString: databaseUrlOrPool }) : databaseUrlOrPool;

  try {
    for (const table of tables) {
      if (!/^[a-z0-9_]+$/.test(table)) {
        throw new Error(`Invalid table name for VACUUM ANALYZE: ${table}`);
      }
      await pool.query(`VACUUM ANALYZE ${table}`);
    }
  } finally {
    if (ownsPool) {
      await pool.end();
    }
  }
}

const isMainModule =
  process.argv[1] &&
  fileURLToPath(import.meta.url).endsWith(process.argv[1].replace(/^.*\/src\//, "/src/"));

if (isMainModule) {
  const config = loadConfig();
  const argv = process.argv.slice(2);

  if (argv.includes("--ensure-partitions")) {
    const ledgerIdx = argv.indexOf("--ledger");
    const ledger = ledgerIdx !== -1 && argv[ledgerIdx + 1] ? Number(argv[ledgerIdx + 1]) : 0;
    ensureLedgerPartitions(config.databaseUrl, ledger)
      .then((parts) => {
        console.log(`Ensured ${parts.length} partitions: ${parts.join(", ")}`);
      })
      .catch((err) => {
        console.error("Partition creation failed:", err);
        process.exitCode = 1;
      });
  } else if (argv.includes("--vacuum")) {
    runVacuumAnalyze(config.databaseUrl)
      .then(() => {
        console.log("VACUUM ANALYZE completed on high-volume event tables.");
      })
      .catch((err) => {
        console.error("VACUUM ANALYZE failed:", err);
        process.exitCode = 1;
      });
  } else if (argv.includes("--status") || argv.includes("db:migrate:status")) {
    getMigrationStatus(config.databaseUrl)
      .then((entries) => {
        for (const entry of entries) {
          const timeInfo = entry.appliedAt ? ` (applied at ${entry.appliedAt})` : "";
          console.log(
            `[${entry.status.toUpperCase()}] ${entry.version} (${entry.checksum.slice(0, 12)}...)${timeInfo}`,
          );
        }
        if (entries.some((e) => e.status === "drifted")) {
          process.exitCode = 1;
        }
      })
      .catch((err) => {
        console.error("Failed to check migration status:", err);
        process.exitCode = 1;
      });
  } else {
    runDatabaseMigrations(config.databaseUrl)
      .then((res) => {
        const list = res.migrations ?? [res];
        for (const m of list) {
          console.log(
            m.applied
              ? `Applied migration ${m.version} (checksum ${m.checksum.slice(0, 12)}...)`
              : `Migration ${m.version} already up to date (checksum ${m.checksum.slice(0, 12)}...)`,
          );
        }
      })
      .catch((err) => {
        console.error("Database migration failed:", err);
        process.exitCode = 1;
      });
  }
}
