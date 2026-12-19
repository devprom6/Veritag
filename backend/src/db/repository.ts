import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import pg from "pg";
import { runDatabaseMigrations, type MigrationResult } from "./migrate.js";

export interface BrandRecord {
  address: string;
  admin: string;
  domain: string;
  verified: boolean;
  createdAt: string;
}

export interface BatchRecord {
  brand: string;
  batchId: string;
  merkleRoot: string;
  warrantyMonths: number;
  productMetaHash: string;
  unitCount: number;
  recalled: boolean;
  recallReasonHash: string | null;
  createdAt: string;
}

export interface BatchUnitProvisionRecord {
  unitId: string;
  brand: string;
  batchId: string;
  serial: string;
  serialHash: string;
  secretHash: string;
  encryptedSecret: string | null;
  proof: string[];
  exportedAt: string | null;
}

export interface UnitRecord {
  unitId: string;
  brand: string;
  batchId: string;
  owner: string;
  status: "Active" | "Flagged" | "Recalled" | "Retired";
  activatedAt: number;
  warrantyExpiry: number;
  claimsUsed: number;
  duplicateAttempts: number;
  scanCount: number;
}

export interface UnitEventRecord {
  id: string;
  unitId: string | null;
  brand: string | null;
  batchId: string | null;
  type: string;
  data: Record<string, unknown>;
  ledger: number;
  txHash: string;
  finalized: boolean;
  createdAt: string;
}

export interface ClaimRecord {
  unitId: string;
  claimId: number;
  serviceCenter: string;
  outcome: "Pending" | "Approved" | "Rejected" | "Repaired" | "Replaced";
  reportHash: string;
  filedAt: number;
  resolvedAt: number | null;
}

export interface FileMetadataRecord {
  hash: string;
  uploader: string;
  mime: string;
  size: number;
  storageKey: string;
  createdAt: string;
}

export interface TransferOfferCache {
  unitId: string;
  codeHash: string;
  expiresAt: number;
}

export interface PasskeyWalletRecord {
  credentialId: string;
  walletAddress: string;
  publicKeyHex: string;
  saltHex: string;
  recoveryAddress: string | null;
  deployed: boolean;
  createdAt: string;
}

export interface ProvenanceEdgeRecord {
  id: string;
  unitId: string;
  fromNode: string;
  toNode: string;
  transitionType: string;
  txHash: string;
  blockTime: string;
}

export interface ProvenanceGraph {
  unitId: string;
  nodes: Array<{ id: string; label: string }>;
  edges: ProvenanceEdgeRecord[];
}

export interface ActivateUnitInput {
  unit: UnitRecord;
  txHash: string;
  ledger: number;
  createdAt: string;
  duplicateCaller: string;
}

export type ActivateUnitResult =
  | { activated: true; unit: UnitRecord }
  | { activated: false; unit: UnitRecord; duplicateAttempts: number };

export interface RedeemTransferOfferInput {
  unitId: string;
  newOwner: string;
  codeHash: string;
  nowSec: number;
  txHash: string;
  ledger: number;
  createdAt: string;
}

export type RedeemTransferOfferResult =
  | {
      ok: true;
      unitId: string;
      from: string;
      to: string;
      warrantyExpiry: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 409 | 410;
      error: string;
    };

export interface CreateClaimInput {
  unitId: string;
  caller: string;
  serviceCenter: string;
  nowSec: number;
  txHash: string;
  ledger: number;
  createdAt: string;
}

export type CreateClaimResult =
  | { ok: true; unitId: string; claimId: number; outcome: "Pending" }
  | { ok: false; status: 403 | 404 | 409; error: string };

export interface ResolveClaimInput {
  unitId: string;
  claimId: number;
  caller: string;
  outcome: "Approved" | "Rejected" | "Repaired" | "Replaced";
  reportHash: string;
  resolvedAt: number;
  txHash: string;
  ledger: number;
  createdAt: string;
}

export type ResolveClaimResult =
  | {
      ok: true;
      unitId: string;
      claimId: number;
      outcome: "Approved" | "Rejected" | "Repaired" | "Replaced";
      reportHash: string;
      resolvedAt: number;
    }
  | { ok: false; status: 403 | 404 | 409; error: string };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function buildProvenanceGraph(unitId: string, edges: ProvenanceEdgeRecord[]): ProvenanceGraph {
  const nodeIds = new Set<string>();
  for (const edge of edges) {
    if (edge.fromNode) nodeIds.add(edge.fromNode);
    if (edge.toNode) nodeIds.add(edge.toNode);
  }
  const nodes = [...nodeIds].map((id) => ({ id, label: id }));
  return { unitId, nodes, edges };
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

export interface PaginationParams {
  limit?: number;
  offset?: number;
  cursor?: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface BatchFilter {
  recalled?: boolean;
}

export interface UnitFilter {
  status?: UnitRecord["status"];
}

export interface ClaimFilter {
  outcome?: ClaimRecord["outcome"];
}

export interface BrandBatchAnalytics {
  batchId: string;
  totalUnits: number;
  activatedUnits: number;
  recalledUnits: number;
  flaggedUnits: number;
  duplicateAttempts: number;
  suspiciousScanUnits: number;
  claimsFiled: number;
}

export function decodeCursorOffset(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = Number.parseInt(decoded, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function encodeCursorOffset(offset: number): string {
  return Buffer.from(String(offset), "utf8").toString("base64url");
}

export function normalizePagination(
  params?: PaginationParams,
  maxLimit = MAX_PAGE_LIMIT,
): { limit: number; offset: number } {
  const rawLimit = params?.limit;
  const limit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(Math.floor(rawLimit), maxLimit))
      : DEFAULT_PAGE_LIMIT;

  const rawOffset =
    params?.offset !== undefined ? params.offset : decodeCursorOffset(params?.cursor);
  const offset =
    typeof rawOffset === "number" && Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;

  return { limit, offset };
}

export function buildPaginatedResult<T>(
  items: T[],
  total: number,
  limit: number,
  offset: number,
): PaginatedResult<T> {
  const hasMore = offset + items.length < total;
  return {
    items,
    total,
    limit,
    offset,
    hasMore,
    nextCursor: hasMore ? encodeCursorOffset(offset + items.length) : null,
  };
}

export function paginateArray<T>(
  allItems: T[],
  params?: PaginationParams,
  maxLimit = MAX_PAGE_LIMIT,
): PaginatedResult<T> {
  const { limit, offset } = normalizePagination(params, maxLimit);
  const sliced = allItems.slice(offset, offset + limit);
  return buildPaginatedResult(sliced, allItems.length, limit, offset);
}

export interface Repository {
  upsertBrand(brand: BrandRecord): Promise<void>;
  getBrand(address: string): Promise<BrandRecord | null>;
  setServiceCenter(brand: string, serviceCenter: string, authorized: boolean): Promise<void>;
  isServiceCenter(brand: string, serviceCenter: string): Promise<boolean>;
  listBrandServiceCenters(brand: string): Promise<string[]>;

  insertBatch(batch: BatchRecord, units: BatchUnitProvisionRecord[]): Promise<void>;
  getBatch(brand: string, batchId: string): Promise<BatchRecord | null>;
  listBrandBatches(
    brand: string,
    pagination?: PaginationParams,
    filter?: BatchFilter,
  ): Promise<PaginatedResult<BatchRecord>>;
  listAllBatches(
    pagination?: PaginationParams,
    filter?: BatchFilter,
  ): Promise<PaginatedResult<BatchRecord>>;
  getBatchUnits(
    brand: string,
    batchId: string,
    pagination?: PaginationParams,
    maxLimit?: number,
  ): Promise<PaginatedResult<BatchUnitProvisionRecord>>;
  getBatchUnitBySerialHash(
    brand: string,
    batchId: string,
    serialHash: string,
  ): Promise<BatchUnitProvisionRecord | null>;
  purgeBatchSecrets(brand: string, batchId: string): Promise<void>;
  markBatchRecalled(brand: string, batchId: string, reasonHash: string): Promise<void>;

  upsertUnit(unit: UnitRecord): Promise<void>;
  getUnit(unitId: string): Promise<UnitRecord | null>;
  listOwnerUnits(
    owner: string,
    pagination?: PaginationParams,
    filter?: UnitFilter,
  ): Promise<PaginatedResult<UnitRecord>>;
  listAllUnits(
    pagination?: PaginationParams,
    filter?: UnitFilter,
  ): Promise<PaginatedResult<UnitRecord>>;
  recordScan(unitId: string, ipHash: string, uaHash: string): Promise<number>;

  appendEvent(event: UnitEventRecord): Promise<void>;
  getUnitEvents(
    unitId: string,
    pagination?: PaginationParams,
  ): Promise<PaginatedResult<UnitEventRecord>>;

  setTransferOffer(offer: TransferOfferCache): Promise<void>;
  getTransferOffer(unitId: string): Promise<TransferOfferCache | null>;
  deleteTransferOffer(unitId: string): Promise<void>;

  upsertClaim(claim: ClaimRecord): Promise<void>;
  getClaim(unitId: string, claimId: number): Promise<ClaimRecord | null>;
  listUnitClaims(unitId: string): Promise<ClaimRecord[]>;
  listServiceCenterClaims(
    serviceCenter: string,
    pagination?: PaginationParams,
    filter?: ClaimFilter,
  ): Promise<PaginatedResult<ClaimRecord>>;

  saveFileMetadata(file: FileMetadataRecord): Promise<void>;
  getFileMetadata(hash: string): Promise<FileMetadataRecord | null>;

  upsertPasskeyWallet(wallet: PasskeyWalletRecord): Promise<void>;
  getPasskeyWallet(credentialId: string): Promise<PasskeyWalletRecord | null>;
  getPasskeyWalletByAddress(walletAddress: string): Promise<PasskeyWalletRecord | null>;

  getProvenanceGraph(unitId: string): Promise<ProvenanceGraph>;
  ping?(): Promise<boolean>;
  close?(): Promise<void>;
}

export class InMemoryRepository implements Repository {
  protected readonly brands = new Map<string, BrandRecord>();
  protected readonly serviceCenters = new Set<string>();
  protected readonly batches = new Map<string, BatchRecord>();
  protected readonly batchUnits = new Map<string, BatchUnitProvisionRecord>();
  protected readonly units = new Map<string, UnitRecord>();
  protected readonly events = new Map<string, UnitEventRecord>();
  protected readonly offers = new Map<string, TransferOfferCache>();

  async ping(): Promise<boolean> {
    return true;
  }
  protected readonly claims = new Map<string, ClaimRecord>();
  protected readonly files = new Map<string, FileMetadataRecord>();
  protected readonly scans = new Map<string, number>();
  protected readonly passkeyWallets = new Map<string, PasskeyWalletRecord>();
  protected readonly provenanceEdges = new Map<string, ProvenanceEdgeRecord>();
  protected readonly nfcTags = new Map<string, NfcTagRecord>();
  protected readonly apiKeys = new Map<string, ApiKeyRecord>();

  async upsertBrand(brand: BrandRecord): Promise<void> {
    this.brands.set(brand.address, { ...brand });
  }

  async getBrand(address: string): Promise<BrandRecord | null> {
    return this.brands.get(address) ?? null;
  }

  async setServiceCenter(brand: string, serviceCenter: string, authorized: boolean): Promise<void> {
    const key = `${brand}:${serviceCenter}`;
    if (authorized) {
      this.serviceCenters.add(key);
    } else {
      this.serviceCenters.delete(key);
    }
  }

  async isServiceCenter(brand: string, serviceCenter: string): Promise<boolean> {
    return this.serviceCenters.has(`${brand}:${serviceCenter}`);
  }

  async listBrandServiceCenters(brand: string): Promise<string[]> {
    const prefix = `${brand}:`;
    return [...this.serviceCenters]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  }

  async insertBatch(batch: BatchRecord, units: BatchUnitProvisionRecord[]): Promise<void> {
    const key = `${batch.brand}:${batch.batchId}`;
    if (this.batches.has(key)) {
      throw new Error("BatchExists");
    }
    this.batches.set(key, { ...batch });
    for (const u of units) {
      this.batchUnits.set(u.unitId, { ...u, proof: [...u.proof] });
    }
  }

  async getBatch(brand: string, batchId: string): Promise<BatchRecord | null> {
    return this.batches.get(`${brand}:${batchId}`) ?? null;
  }

  async listBrandBatches(
    brand: string,
    pagination?: PaginationParams,
    filter?: BatchFilter,
  ): Promise<PaginatedResult<BatchRecord>> {
    const filtered = [...this.batches.values()].filter(
      (b) => b.brand === brand && (filter?.recalled === undefined || b.recalled === filter.recalled),
    );
    return paginateArray(filtered, pagination);
  }

  async listAllBatches(
    pagination?: PaginationParams,
    filter?: BatchFilter,
  ): Promise<PaginatedResult<BatchRecord>> {
    const filtered = [...this.batches.values()].filter(
      (b) => filter?.recalled === undefined || b.recalled === filter.recalled,
    );
    return paginateArray(filtered, pagination);
  }

  async getBatchUnits(
    brand: string,
    batchId: string,
    pagination?: PaginationParams,
    maxLimit = MAX_PAGE_LIMIT,
  ): Promise<PaginatedResult<BatchUnitProvisionRecord>> {
    const filtered = [...this.batchUnits.values()].filter(
      (u) => u.brand === brand && u.batchId === batchId,
    );
    return paginateArray(filtered, pagination, maxLimit);
  }

  async getBatchUnitBySerialHash(
    brand: string,
    batchId: string,
    serialHash: string,
  ): Promise<BatchUnitProvisionRecord | null> {
    for (const u of this.batchUnits.values()) {
      if (u.brand === brand && u.batchId === batchId && u.serialHash === serialHash) {
        return u;
      }
    }
    return null;
  }

  async purgeBatchSecrets(brand: string, batchId: string): Promise<void> {
    const now = new Date().toISOString();
    for (const [id, u] of this.batchUnits.entries()) {
      if (u.brand === brand && u.batchId === batchId) {
        this.batchUnits.set(id, { ...u, encryptedSecret: null, exportedAt: now });
      }
    }
  }

  async markBatchRecalled(brand: string, batchId: string, reasonHash: string): Promise<void> {
    const key = `${brand}:${batchId}`;
    const existing = this.batches.get(key);
    if (existing) {
      this.batches.set(key, { ...existing, recalled: true, recallReasonHash: reasonHash });
    }
    for (const [uid, unit] of this.units.entries()) {
      if (unit.brand === brand && unit.batchId === batchId && unit.status === "Active") {
        this.units.set(uid, { ...unit, status: "Recalled" });
      }
    }
  }

  async upsertUnit(unit: UnitRecord): Promise<void> {
    const currentScans = this.scans.get(unit.unitId) ?? unit.scanCount;
    this.units.set(unit.unitId, { ...unit, scanCount: currentScans });
  }

  async getUnit(unitId: string): Promise<UnitRecord | null> {
    const u = this.units.get(unitId);
    if (!u) return null;
    return { ...u, scanCount: this.scans.get(unitId) ?? u.scanCount };
  }

  async listOwnerUnits(
    owner: string,
    pagination?: PaginationParams,
    filter?: UnitFilter,
  ): Promise<PaginatedResult<UnitRecord>> {
    const filtered = [...this.units.values()].filter(
      (u) => u.owner === owner && (filter?.status === undefined || u.status === filter.status),
    );
    return paginateArray(filtered, pagination);
  }

  async listAllUnits(
    pagination?: PaginationParams,
    filter?: UnitFilter,
  ): Promise<PaginatedResult<UnitRecord>> {
    const filtered = [...this.units.values()].filter(
      (u) => filter?.status === undefined || u.status === filter.status,
    );
    return paginateArray(filtered, pagination);
  }

  async recordScan(unitId: string, _ipHash: string, _uaHash: string): Promise<number> {
    const next = (this.scans.get(unitId) ?? 0) + 1;
    this.scans.set(unitId, next);
    const existing = this.units.get(unitId);
    if (existing) {
      this.units.set(unitId, { ...existing, scanCount: next });
    }
    return next;
  }

  async appendEvent(event: UnitEventRecord): Promise<void> {
    this.events.set(event.id, { ...event });
    if (event.unitId) {
      if (event.type === "unit_activated") {
        this.provenanceEdges.set(`${event.id}:UnitActivated`, {
          id: `${event.id}:UnitActivated`,
          unitId: event.unitId,
          fromNode: String(event.data.brand ?? event.brand ?? ""),
          toNode: String(event.data.owner ?? ""),
          transitionType: "UnitActivated",
          txHash: event.txHash,
          blockTime: event.createdAt,
        });
      } else if (event.type === "unit_transferred") {
        this.provenanceEdges.set(`${event.id}:UnitTransferred`, {
          id: `${event.id}:UnitTransferred`,
          unitId: event.unitId,
          fromNode: String(event.data.from ?? ""),
          toNode: String(event.data.to ?? ""),
          transitionType: "UnitTransferred",
          txHash: event.txHash,
          blockTime: event.createdAt,
        });
      } else if (event.type === "claim_resolved" && event.data.outcome === "Replaced") {
        const unit = this.units.get(event.unitId);
        this.provenanceEdges.set(`${event.id}:UnitRetired`, {
          id: `${event.id}:UnitRetired`,
          unitId: event.unitId,
          fromNode: unit?.owner ?? "",
          toNode: "RETIRED",
          transitionType: "UnitRetired",
          txHash: event.txHash,
          blockTime: event.createdAt,
        });
      }
    }
  }

  async getUnitEvents(
    unitId: string,
    pagination?: PaginationParams,
  ): Promise<PaginatedResult<UnitEventRecord>> {
    const sorted = [...this.events.values()]
      .filter((e) => e.unitId === unitId)
      .sort((a, b) => {
        const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
        if (timeDiff !== 0) return timeDiff;
        return a.ledger - b.ledger;
      });
  }

  async setTransferOffer(offer: TransferOfferCache): Promise<void> {
    this.offers.set(offer.unitId, { ...offer });
  }

  async getTransferOffer(unitId: string): Promise<TransferOfferCache | null> {
    return this.offers.get(unitId) ?? null;
  }

  async deleteTransferOffer(unitId: string): Promise<void> {
    this.offers.delete(unitId);
  }

  async upsertClaim(claim: ClaimRecord): Promise<void> {
    this.claims.set(`${claim.unitId}:${claim.claimId}`, { ...claim });
  }

  async getClaim(unitId: string, claimId: number): Promise<ClaimRecord | null> {
    return this.claims.get(`${unitId}:${claimId}`) ?? null;
  }

  async listUnitClaims(unitId: string): Promise<ClaimRecord[]> {
    return [...this.claims.values()]
      .filter((c) => c.unitId === unitId)
      .sort((a, b) => a.claimId - b.claimId);
  }

  async listServiceCenterClaims(
    serviceCenter: string,
    pagination?: PaginationParams,
    filter?: ClaimFilter,
  ): Promise<PaginatedResult<ClaimRecord>> {
    const filtered = [...this.claims.values()].filter(
      (c) =>
        c.serviceCenter === serviceCenter &&
        (filter?.outcome === undefined || c.outcome === filter.outcome),
    );
    return paginateArray(filtered, pagination);
  }

  async saveFileMetadata(file: FileMetadataRecord): Promise<void> {
    this.files.set(file.hash, { ...file });
  }

  async getFileMetadata(hash: string): Promise<FileMetadataRecord | null> {
    return this.files.get(hash) ?? null;
  }

  async upsertPasskeyWallet(wallet: PasskeyWalletRecord): Promise<void> {
    this.passkeyWallets.set(wallet.credentialId, { ...wallet });
  }

  async getPasskeyWallet(credentialId: string): Promise<PasskeyWalletRecord | null> {
    return this.passkeyWallets.get(credentialId) ?? null;
  }

  async getPasskeyWalletByAddress(walletAddress: string): Promise<PasskeyWalletRecord | null> {
    for (const w of this.passkeyWallets.values()) {
      if (w.walletAddress === walletAddress) {
        return w;
      }
    }
    return null;
  }

  async getProvenanceGraph(unitId: string): Promise<ProvenanceGraph> {
    const edges = [...this.provenanceEdges.values()]
      .filter((e) => e.unitId === unitId)
      .sort((a, b) => a.blockTime.localeCompare(b.blockTime) || a.id.localeCompare(b.id));
    return buildProvenanceGraph(unitId, edges);
  }

  async getBrandAnalytics(brand: string): Promise<BrandBatchAnalytics[]> {
    const brandBatches = [...this.batches.values()].filter((b) => b.brand === brand);
    const unitsByBatch = new Map<string, UnitRecord[]>();
    const unitBatchMap = new Map<string, string>();
    for (const u of this.units.values()) {
      if (u.brand !== brand) continue;
      unitBatchMap.set(u.unitId, u.batchId);
      const list = unitsByBatch.get(u.batchId);
      if (list) list.push(u);
      else unitsByBatch.set(u.batchId, [u]);
    }

    const claimsByBatch = new Map<string, number>();
    for (const c of this.claims.values()) {
      const batchId = unitBatchMap.get(c.unitId);
      if (batchId) {
        claimsByBatch.set(batchId, (claimsByBatch.get(batchId) ?? 0) + 1);
      }
    }

    return brandBatches.map((b) => {
      const batchUnits = unitsByBatch.get(b.batchId) ?? [];
      let recalledUnits = 0;
      let flaggedUnits = 0;
      let duplicateAttempts = 0;
      let suspiciousScanUnits = 0;
      for (const u of batchUnits) {
        if (u.status === "Recalled") recalledUnits++;
        if (u.status === "Flagged") flaggedUnits++;
        duplicateAttempts += u.duplicateAttempts;
        if ((this.scans.get(u.unitId) ?? u.scanCount) > 50) suspiciousScanUnits++;
      }
      return {
        batchId: b.batchId,
        totalUnits: b.unitCount,
        activatedUnits: batchUnits.length,
        recalledUnits,
        flaggedUnits,
        duplicateAttempts,
        suspiciousScanUnits,
        claimsFiled: claimsByBatch.get(b.batchId) ?? 0,
      };
    });
  }
}

/**
 * Local file-backed repository extending InMemoryRepository for zero-Docker local development.
 */
export class JsonFileRepository extends InMemoryRepository {
  private readonly filePath: string;

  constructor(filePath = ".data/veritag-db.json") {
    super();
    this.filePath = filePath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, unknown>;
      for (const b of (raw.brands as BrandRecord[] | undefined) ?? []) {
        this.brands.set(b.address, b);
      }
      for (const sc of (raw.serviceCenters as string[] | undefined) ?? []) {
        this.serviceCenters.add(sc);
      }
      for (const b of (raw.batches as BatchRecord[] | undefined) ?? []) {
        this.batches.set(`${b.brand}:${b.batchId}`, b);
      }
      for (const u of (raw.batchUnits as BatchUnitProvisionRecord[] | undefined) ?? []) {
        this.batchUnits.set(u.unitId, u);
      }
      for (const u of (raw.units as UnitRecord[] | undefined) ?? []) {
        this.units.set(u.unitId, u);
      }
      for (const e of (raw.events as UnitEventRecord[] | undefined) ?? []) {
        this.events.set(e.id, e);
      }
      for (const o of (raw.offers as TransferOfferCache[] | undefined) ?? []) {
        this.offers.set(o.unitId, o);
      }
      for (const c of (raw.claims as ClaimRecord[] | undefined) ?? []) {
        this.claims.set(`${c.unitId}:${c.claimId}`, c);
      }
      for (const f of (raw.files as FileMetadataRecord[] | undefined) ?? []) {
        this.files.set(f.hash, f);
      }
      for (const w of (raw.passkeyWallets as PasskeyWalletRecord[] | undefined) ?? []) {
        this.passkeyWallets.set(w.credentialId, w);
      }
      for (const edge of (raw.provenanceEdges as ProvenanceEdgeRecord[] | undefined) ?? []) {
        this.provenanceEdges.set(edge.id, edge);
      }
      for (const [unitId, count] of (raw.scans as Array<[string, number]> | undefined) ?? []) {
        this.scans.set(unitId, count);
      }
    } catch {
      // Ignore corrupt local state on boot
    }
  }

  private flushToDisk(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const snapshot = {
      brands: [...this.brands.values()],
      serviceCenters: [...this.serviceCenters],
      batches: [...this.batches.values()],
      batchUnits: [...this.batchUnits.values()],
      units: [...this.units.values()],
      events: [...this.events.values()],
      offers: [...this.offers.values()],
      claims: [...this.claims.values()],
      files: [...this.files.values()],
      passkeyWallets: [...this.passkeyWallets.values()],
      provenanceEdges: [...this.provenanceEdges.values()],
      scans: [...this.scans.entries()],
    };
    writeFileSync(this.filePath, JSON.stringify(snapshot, null, 2), "utf8");
  }

  override async upsertBrand(brand: BrandRecord): Promise<void> {
    await super.upsertBrand(brand);
    this.flushToDisk();
  }

  override async setServiceCenter(
    brand: string,
    serviceCenter: string,
    authorized: boolean,
  ): Promise<void> {
    await super.setServiceCenter(brand, serviceCenter, authorized);
    this.flushToDisk();
  }

  override async insertBatch(
    batch: BatchRecord,
    units: BatchUnitProvisionRecord[],
  ): Promise<void> {
    await super.insertBatch(batch, units);
    this.flushToDisk();
  }

  override async purgeBatchSecrets(brand: string, batchId: string): Promise<void> {
    await super.purgeBatchSecrets(brand, batchId);
    this.flushToDisk();
  }

  override async markBatchRecalled(
    brand: string,
    batchId: string,
    reasonHash: string,
  ): Promise<void> {
    await super.markBatchRecalled(brand, batchId, reasonHash);
    this.flushToDisk();
  }

  override async upsertUnit(unit: UnitRecord): Promise<void> {
    await super.upsertUnit(unit);
    this.flushToDisk();
  }

  override async recordScan(unitId: string, ipHash: string, uaHash: string): Promise<number> {
    const count = await super.recordScan(unitId, ipHash, uaHash);
    this.flushToDisk();
    return count;
  }

  override async appendEvent(event: UnitEventRecord): Promise<void> {
    await super.appendEvent(event);
    this.flushToDisk();
  }

  override async setTransferOffer(offer: TransferOfferCache): Promise<void> {
    await super.setTransferOffer(offer);
    this.flushToDisk();
  }

  override async deleteTransferOffer(unitId: string): Promise<void> {
    await super.deleteTransferOffer(unitId);
    this.flushToDisk();
  }

  override async upsertClaim(claim: ClaimRecord): Promise<void> {
    await super.upsertClaim(claim);
    this.flushToDisk();
  }

  override async saveFileMetadata(file: FileMetadataRecord): Promise<void> {
    await super.saveFileMetadata(file);
    this.flushToDisk();
  }

  override async upsertPasskeyWallet(wallet: PasskeyWalletRecord): Promise<void> {
    await super.upsertPasskeyWallet(wallet);
    this.flushToDisk();
  }

  override async activateUnitAtomically(input: ActivateUnitInput): Promise<ActivateUnitResult> {
    const result = await super.activateUnitAtomically(input);
    this.flushToDisk();
    return result;
  }

  override async redeemTransferOfferAtomically(
    input: RedeemTransferOfferInput,
  ): Promise<RedeemTransferOfferResult> {
    const result = await super.redeemTransferOfferAtomically(input);
    if (result.ok) {
      this.flushToDisk();
    }
    return result;
  }

  override async createClaimAtomically(input: CreateClaimInput): Promise<CreateClaimResult> {
    const result = await super.createClaimAtomically(input);
    if (result.ok) {
      this.flushToDisk();
    }
    return result;
  }

  override async resolveClaimAtomically(input: ResolveClaimInput): Promise<ResolveClaimResult> {
    const result = await super.resolveClaimAtomically(input);
    if (result.ok) {
      this.flushToDisk();
    }
    return result;
  }
}

export class PostgresRepository implements Repository {
  private readonly pool: pg.Pool;

  constructor(databaseUrlOrPool: string | pg.Pool) {
    this.pool =
      typeof databaseUrlOrPool === "string"
        ? new pg.Pool({ connectionString: databaseUrlOrPool })
        : databaseUrlOrPool;
  }

  getPool(): pg.Pool {
    return this.pool;
  }

  async ensureSchema(): Promise<MigrationResult> {
    return runDatabaseMigrations(this.pool);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async upsertBrand(brand: BrandRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO brands (address, admin, domain, verified, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (address) DO UPDATE
       SET admin = EXCLUDED.admin, domain = EXCLUDED.domain, verified = EXCLUDED.verified`,
      [brand.address, brand.admin, brand.domain, brand.verified, brand.createdAt],
    );
  }

  async getBrand(address: string): Promise<BrandRecord | null> {
    const res = await this.pool.query(
      `SELECT address, admin, domain, verified, created_at FROM brands WHERE address = $1`,
      [address],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      address: String(row.address),
      admin: String(row.admin),
      domain: String(row.domain),
      verified: Boolean(row.verified),
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  }

  async setServiceCenter(brand: string, serviceCenter: string, authorized: boolean): Promise<void> {
    await this.pool.query(
      `INSERT INTO service_centers (brand, service_center, authorized, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (brand, service_center) DO UPDATE
       SET authorized = EXCLUDED.authorized, updated_at = NOW()`,
      [brand, serviceCenter, authorized],
    );
  }

  async isServiceCenter(brand: string, serviceCenter: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT authorized FROM service_centers WHERE brand = $1 AND service_center = $2`,
      [brand, serviceCenter],
    );
    return Boolean(res.rows[0]?.authorized);
  }

  async listBrandServiceCenters(brand: string): Promise<string[]> {
    const res = await this.pool.query(
      `SELECT service_center FROM service_centers WHERE brand = $1 AND authorized = TRUE ORDER BY updated_at ASC`,
      [brand],
    );
    return res.rows.map((row) => String(row.service_center));
  }

  async insertBatch(batch: BatchRecord, units: BatchUnitProvisionRecord[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO batches (brand, batch_id, merkle_root, warranty_months, product_meta_hash, unit_count, recalled, recall_reason_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          batch.brand,
          batch.batchId,
          batch.merkleRoot,
          batch.warrantyMonths,
          batch.productMetaHash,
          batch.unitCount,
          batch.recalled,
          batch.recallReasonHash,
          batch.createdAt,
        ],
      );
      const chunkSize = 1000;
      for (let i = 0; i < units.length; i += chunkSize) {
        const chunk = units.slice(i, i + chunkSize);
        const unitIds: string[] = [];
        const brands: string[] = [];
        const batchIds: string[] = [];
        const serials: string[] = [];
        const serialHashes: string[] = [];
        const secretHashes: string[] = [];
        const encryptedSecrets: (string | null)[] = [];
        const proofs: string[] = [];

        for (const u of chunk) {
          unitIds.push(u.unitId);
          brands.push(u.brand);
          batchIds.push(u.batchId);
          serials.push(u.serial);
          serialHashes.push(u.serialHash);
          secretHashes.push(u.secretHash);
          encryptedSecrets.push(u.encryptedSecret);
          proofs.push(JSON.stringify(u.proof));
        }

        await client.query(
          `INSERT INTO batch_units (unit_id, brand, batch_id, serial, serial_hash, secret_hash, encrypted_secret, proof)
           SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::jsonb[])`,
          [unitIds, brands, batchIds, serials, serialHashes, secretHashes, encryptedSecrets, proofs],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getBatch(brand: string, batchId: string): Promise<BatchRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM batches WHERE brand = $1 AND batch_id = $2`,
      [brand, batchId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      brand: String(row.brand),
      batchId: String(row.batch_id),
      merkleRoot: String(row.merkle_root),
      warrantyMonths: Number(row.warranty_months),
      productMetaHash: String(row.product_meta_hash),
      unitCount: Number(row.unit_count),
      recalled: Boolean(row.recalled),
      recallReasonHash: row.recall_reason_hash ? String(row.recall_reason_hash) : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  }

  async listBrandBatches(
    brand: string,
    pagination?: PaginationParams,
    filter?: BatchFilter,
  ): Promise<PaginatedResult<BatchRecord>> {
    const { limit, offset } = normalizePagination(pagination);
    const conditions = ["brand = $1"];
    const params: unknown[] = [brand];
    if (filter?.recalled !== undefined) {
      params.push(filter.recalled);
      conditions.push(`recalled = $${params.length}`);
    }
    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::bigint AS total FROM batches ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const res = await this.pool.query(
      `SELECT * FROM batches ${whereClause} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    const items = res.rows.map((row) => ({
      brand: String(row.brand),
      batchId: String(row.batch_id),
      merkleRoot: String(row.merkle_root),
      warrantyMonths: Number(row.warranty_months),
      productMetaHash: String(row.product_meta_hash),
      unitCount: Number(row.unit_count),
      recalled: Boolean(row.recalled),
      recallReasonHash: row.recall_reason_hash ? String(row.recall_reason_hash) : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
    }));
    return buildPaginatedResult(items, total, limit, offset);
  }

  async listAllBatches(
    pagination?: PaginationParams,
    filter?: BatchFilter,
  ): Promise<PaginatedResult<BatchRecord>> {
    const { limit, offset } = normalizePagination(pagination);
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter?.recalled !== undefined) {
      params.push(filter.recalled);
      conditions.push(`recalled = $${params.length}`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::bigint AS total FROM batches ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const res = await this.pool.query(
      `SELECT * FROM batches ${whereClause} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    const items = res.rows.map((row) => ({
      brand: String(row.brand),
      batchId: String(row.batch_id),
      merkleRoot: String(row.merkle_root),
      warrantyMonths: Number(row.warranty_months),
      productMetaHash: String(row.product_meta_hash),
      unitCount: Number(row.unit_count),
      recalled: Boolean(row.recalled),
      recallReasonHash: row.recall_reason_hash ? String(row.recall_reason_hash) : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
    }));
    return buildPaginatedResult(items, total, limit, offset);
  }

  async getBatchUnits(
    brand: string,
    batchId: string,
    pagination?: PaginationParams,
    maxLimit = MAX_PAGE_LIMIT,
  ): Promise<PaginatedResult<BatchUnitProvisionRecord>> {
    const { limit, offset } = normalizePagination(pagination, maxLimit);
    const countRes = await this.pool.query(
      `SELECT COUNT(*)::bigint AS total FROM batch_units WHERE brand = $1 AND batch_id = $2`,
      [brand, batchId],
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const res = await this.pool.query(
      `SELECT * FROM batch_units WHERE brand = $1 AND batch_id = $2 ORDER BY created_at ASC LIMIT $3 OFFSET $4`,
      [brand, batchId, limit, offset],
    );
    const items = res.rows.map((row) => ({
      unitId: String(row.unit_id),
      brand: String(row.brand),
      batchId: String(row.batch_id),
      serial: String(row.serial),
      serialHash: String(row.serial_hash),
      secretHash: String(row.secret_hash),
      encryptedSecret: row.encrypted_secret ? String(row.encrypted_secret) : null,
      proof: row.proof as string[],
      exportedAt: row.exported_at ? new Date(String(row.exported_at)).toISOString() : null,
    }));
    return buildPaginatedResult(items, total, limit, offset);
  }

  async getBatchUnitBySerialHash(
    brand: string,
    batchId: string,
    serialHash: string,
  ): Promise<BatchUnitProvisionRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM batch_units WHERE brand = $1 AND batch_id = $2 AND serial_hash = $3`,
      [brand, batchId, serialHash],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      unitId: String(row.unit_id),
      brand: String(row.brand),
      batchId: String(row.batch_id),
      serial: String(row.serial),
      serialHash: String(row.serial_hash),
      secretHash: String(row.secret_hash),
      encryptedSecret: row.encrypted_secret ? String(row.encrypted_secret) : null,
      proof: row.proof as string[],
      exportedAt: row.exported_at ? new Date(String(row.exported_at)).toISOString() : null,
    };
  }

  async purgeBatchSecrets(brand: string, batchId: string): Promise<void> {
    await this.pool.query(
      `UPDATE batch_units SET encrypted_secret = NULL, exported_at = NOW() WHERE brand = $1 AND batch_id = $2`,
      [brand, batchId],
    );
  }

  async markBatchRecalled(brand: string, batchId: string, reasonHash: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE batches SET recalled = TRUE, recall_reason_hash = $3 WHERE brand = $1 AND batch_id = $2`,
        [brand, batchId, reasonHash],
      );
      await client.query(
        `UPDATE units SET status = 'Recalled', updated_at = NOW() WHERE brand = $1 AND batch_id = $2 AND status = 'Active'`,
        [brand, batchId],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async upsertUnit(unit: UnitRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO units (unit_id, brand, batch_id, owner, status, activated_at, warranty_expiry, claims_used, duplicate_attempts, scan_count, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
       ON CONFLICT (unit_id) DO UPDATE
       SET owner = EXCLUDED.owner,
           status = EXCLUDED.status,
           claims_used = EXCLUDED.claims_used,
           duplicate_attempts = EXCLUDED.duplicate_attempts,
           updated_at = NOW()`,
      [
        unit.unitId,
        unit.brand,
        unit.batchId,
        unit.owner,
        unit.status,
        unit.activatedAt,
        unit.warrantyExpiry,
        unit.claimsUsed,
        unit.duplicateAttempts,
        unit.scanCount,
      ],
    );
  }

  async getUnit(unitId: string): Promise<UnitRecord | null> {
    const res = await this.pool.query(`SELECT * FROM units WHERE unit_id = $1`, [unitId]);
    const row = res.rows[0];
    if (!row) return null;
    return {
      unitId: String(row.unit_id),
      brand: String(row.brand),
      batchId: String(row.batch_id),
      owner: String(row.owner),
      status: String(row.status) as UnitRecord["status"],
      activatedAt: Number(row.activated_at),
      warrantyExpiry: Number(row.warranty_expiry),
      claimsUsed: Number(row.claims_used),
      duplicateAttempts: Number(row.duplicate_attempts),
      scanCount: Number(row.scan_count),
    };
  }

  async listOwnerUnits(
    owner: string,
    pagination?: PaginationParams,
    filter?: UnitFilter,
  ): Promise<PaginatedResult<UnitRecord>> {
    const { limit, offset } = normalizePagination(pagination);
    const conditions = ["owner = $1"];
    const params: unknown[] = [owner];
    if (filter?.status !== undefined) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::bigint AS total FROM units ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const res = await this.pool.query(
      `SELECT * FROM units ${whereClause} ORDER BY activated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    const items = res.rows.map((row) => ({
      unitId: String(row.unit_id),
      brand: String(row.brand),
      batchId: String(row.batch_id),
      owner: String(row.owner),
      status: String(row.status) as UnitRecord["status"],
      activatedAt: Number(row.activated_at),
      warrantyExpiry: Number(row.warranty_expiry),
      claimsUsed: Number(row.claims_used),
      duplicateAttempts: Number(row.duplicate_attempts),
      scanCount: Number(row.scan_count),
    }));
    return buildPaginatedResult(items, total, limit, offset);
  }

  async listAllUnits(
    pagination?: PaginationParams,
    filter?: UnitFilter,
  ): Promise<PaginatedResult<UnitRecord>> {
    const { limit, offset } = normalizePagination(pagination);
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter?.status !== undefined) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::bigint AS total FROM units ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const res = await this.pool.query(
      `SELECT * FROM units ${whereClause} ORDER BY activated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    const items = res.rows.map((row) => ({
      unitId: String(row.unit_id),
      brand: String(row.brand),
      batchId: String(row.batch_id),
      owner: String(row.owner),
      status: String(row.status) as UnitRecord["status"],
      activatedAt: Number(row.activated_at),
      warrantyExpiry: Number(row.warranty_expiry),
      claimsUsed: Number(row.claims_used),
      duplicateAttempts: Number(row.duplicate_attempts),
      scanCount: Number(row.scan_count),
    }));
    return buildPaginatedResult(items, total, limit, offset);
  }

  async recordScan(unitId: string, ipHash: string, uaHash: string): Promise<number> {
    const res = await this.pool.query(
      `WITH inserted AS (
         INSERT INTO scans (unit_id, ip_hash, ua_hash)
         VALUES ($1, $2, $3)
         RETURNING 1
       ),
       updated AS (
         UPDATE units
         SET scan_count = scan_count + 1, updated_at = NOW()
         WHERE unit_id = $1
         RETURNING scan_count
       )
       SELECT COALESCE(
         (SELECT scan_count FROM updated),
         (SELECT COUNT(*)::bigint + (SELECT COUNT(*) FROM inserted) FROM scans WHERE unit_id = $1)
       ) AS total`,
      [unitId, ipHash, uaHash],
    );
    return Number(res.rows[0]?.total ?? 1);
  }

  private async insertEventWithSideEffects(
    client: pg.PoolClient,
    event: UnitEventRecord,
  ): Promise<void> {
    await client.query(
      `INSERT INTO unit_events (id, unit_id, brand, batch_id, type, data, ledger, tx_hash, finalized, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET finalized = EXCLUDED.finalized`,
      [
        event.id,
        event.unitId,
        event.brand,
        event.batchId,
        event.type,
        JSON.stringify(event.data),
        event.ledger,
        event.txHash,
        event.finalized,
        event.createdAt,
      ],
    );

    if (!event.unitId) return;

    if (event.type === "unit_activated") {
      await client.query(
        `INSERT INTO unit_provenance_edges (id, unit_id, from_node, to_node, transition_type, tx_hash, block_time)
         VALUES ($1, $2, $3, $4, 'UnitActivated', $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [
          `${event.id}:UnitActivated`,
          event.unitId,
          String(event.data.brand ?? event.brand ?? ""),
          String(event.data.owner ?? ""),
          event.txHash,
          event.createdAt,
        ],
      );
    } else if (event.type === "unit_transferred") {
      const fromAccount = String(event.data.from ?? "");
      const toAccount = String(event.data.to ?? "");
      await client.query(
        `INSERT INTO unit_provenance_edges (id, unit_id, from_node, to_node, transition_type, tx_hash, block_time)
         VALUES ($1, $2, $3, $4, 'UnitTransferred', $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [
          `${event.id}:UnitTransferred`,
          event.unitId,
          fromAccount,
          toAccount,
          event.txHash,
          event.createdAt,
        ],
      );
      await client.query(
        `INSERT INTO unit_transfers (id, unit_id, from_account, to_account, ledger, tx_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id, ledger) DO NOTHING`,
        [
          event.id,
          event.unitId,
          fromAccount,
          toAccount,
          event.ledger,
          event.txHash,
          event.createdAt,
        ],
      );
    } else if (event.type === "claim_resolved" && event.data.outcome === "Replaced") {
      const unitRes = await client.query(`SELECT owner FROM units WHERE unit_id = $1`, [
        event.unitId,
      ]);
      const fromNode = String(unitRes.rows[0]?.owner ?? "");
      await client.query(
        `INSERT INTO unit_provenance_edges (id, unit_id, from_node, to_node, transition_type, tx_hash, block_time)
         VALUES ($1, $2, $3, 'RETIRED', 'UnitRetired', $4, $5)
         ON CONFLICT (id) DO NOTHING`,
        [
          `${event.id}:UnitRetired`,
          event.unitId,
          fromNode,
          event.txHash,
          event.createdAt,
        ],
      );
    }
  }

  async appendEvent(event: UnitEventRecord): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.insertEventWithSideEffects(client, event);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getUnitEvents(unitId: string): Promise<UnitEventRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM unit_events WHERE unit_id = $1 ORDER BY created_at ASC, ledger ASC`,
      [unitId],
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const res = await this.pool.query(
      `SELECT * FROM unit_events WHERE unit_id = $1 ORDER BY ledger ASC, created_at ASC LIMIT $2 OFFSET $3`,
      [unitId, limit, offset],
    );
    const items = res.rows.map((row) => ({
      id: String(row.id),
      unitId: row.unit_id ? String(row.unit_id) : null,
      brand: row.brand ? String(row.brand) : null,
      batchId: row.batch_id ? String(row.batch_id) : null,
      type: String(row.type),
      data: (row.data ?? {}) as Record<string, unknown>,
      ledger: Number(row.ledger),
      txHash: String(row.tx_hash),
      finalized: Boolean(row.finalized),
      createdAt: new Date(String(row.created_at)).toISOString(),
    }));
    return buildPaginatedResult(items, total, limit, offset);
  }

  async setTransferOffer(offer: TransferOfferCache): Promise<void> {
    await this.pool.query(
      `INSERT INTO transfer_offers (unit_id, code_hash, expires_at, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (unit_id) DO UPDATE
       SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, updated_at = NOW()`,
      [offer.unitId, offer.codeHash, offer.expiresAt],
    );
  }

  async getTransferOffer(unitId: string): Promise<TransferOfferCache | null> {
    const res = await this.pool.query(
      `SELECT unit_id, code_hash, expires_at FROM transfer_offers WHERE unit_id = $1`,
      [unitId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      unitId: String(row.unit_id),
      codeHash: String(row.code_hash),
      expiresAt: Number(row.expires_at),
    };
  }

  async deleteTransferOffer(unitId: string): Promise<void> {
    await this.pool.query(`DELETE FROM transfer_offers WHERE unit_id = $1`, [unitId]);
  }

  async upsertClaim(claim: ClaimRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO claims (unit_id, claim_id, service_center, outcome, report_hash, filed_at, resolved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (unit_id, claim_id) DO UPDATE
       SET outcome = EXCLUDED.outcome, report_hash = EXCLUDED.report_hash, resolved_at = EXCLUDED.resolved_at`,
      [
        claim.unitId,
        claim.claimId,
        claim.serviceCenter,
        claim.outcome,
        claim.reportHash,
        claim.filedAt,
        claim.resolvedAt,
      ],
    );
  }

  async getClaim(unitId: string, claimId: number): Promise<ClaimRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM claims WHERE unit_id = $1 AND claim_id = $2`,
      [unitId, claimId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      unitId: String(row.unit_id),
      claimId: Number(row.claim_id),
      serviceCenter: String(row.service_center),
      outcome: String(row.outcome) as ClaimRecord["outcome"],
      reportHash: String(row.report_hash),
      filedAt: Number(row.filed_at),
      resolvedAt: row.resolved_at !== null ? Number(row.resolved_at) : null,
    };
  }

  async listUnitClaims(unitId: string): Promise<ClaimRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM claims WHERE unit_id = $1 ORDER BY claim_id ASC`,
      [unitId],
    );
    return res.rows.map((row) => ({
      unitId: String(row.unit_id),
      claimId: Number(row.claim_id),
      serviceCenter: String(row.service_center),
      outcome: String(row.outcome) as ClaimRecord["outcome"],
      reportHash: String(row.report_hash),
      filedAt: Number(row.filed_at),
      resolvedAt: row.resolved_at !== null ? Number(row.resolved_at) : null,
    }));
  }

  async listServiceCenterClaims(
    serviceCenter: string,
    pagination?: PaginationParams,
    filter?: ClaimFilter,
  ): Promise<PaginatedResult<ClaimRecord>> {
    const { limit, offset } = normalizePagination(pagination);
    const conditions = ["service_center = $1"];
    const params: unknown[] = [serviceCenter];
    if (filter?.outcome !== undefined) {
      params.push(filter.outcome);
      conditions.push(`outcome = $${params.length}`);
    }
    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::bigint AS total FROM claims ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const res = await this.pool.query(
      `SELECT * FROM claims ${whereClause} ORDER BY filed_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    const items = res.rows.map((row) => ({
      unitId: String(row.unit_id),
      claimId: Number(row.claim_id),
      serviceCenter: String(row.service_center),
      outcome: String(row.outcome) as ClaimRecord["outcome"],
      reportHash: String(row.report_hash),
      filedAt: Number(row.filed_at),
      resolvedAt: row.resolved_at !== null ? Number(row.resolved_at) : null,
    }));
    return buildPaginatedResult(items, total, limit, offset);
  }

  async saveFileMetadata(file: FileMetadataRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO files (hash, uploader, mime, size, storage_key, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (hash) DO NOTHING`,
      [file.hash, file.uploader, file.mime, file.size, file.storageKey, file.createdAt],
    );
  }

  async getFileMetadata(hash: string): Promise<FileMetadataRecord | null> {
    const res = await this.pool.query(`SELECT * FROM files WHERE hash = $1`, [hash]);
    const row = res.rows[0];
    if (!row) return null;
    return {
      hash: String(row.hash),
      uploader: String(row.uploader),
      mime: String(row.mime),
      size: Number(row.size),
      storageKey: String(row.storage_key),
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  }

  async upsertPasskeyWallet(wallet: PasskeyWalletRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO passkey_wallets (credential_id, wallet_address, public_key_hex, salt_hex, recovery_address, deployed, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (credential_id) DO UPDATE
       SET wallet_address = EXCLUDED.wallet_address,
           public_key_hex = EXCLUDED.public_key_hex,
           recovery_address = EXCLUDED.recovery_address,
           deployed = EXCLUDED.deployed`,
      [
        wallet.credentialId,
        wallet.walletAddress,
        wallet.publicKeyHex,
        wallet.saltHex,
        wallet.recoveryAddress,
        wallet.deployed,
        wallet.createdAt,
      ],
    );
  }

  async getPasskeyWallet(credentialId: string): Promise<PasskeyWalletRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM passkey_wallets WHERE credential_id = $1`,
      [credentialId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      credentialId: String(row.credential_id),
      walletAddress: String(row.wallet_address),
      publicKeyHex: String(row.public_key_hex),
      saltHex: String(row.salt_hex),
      recoveryAddress: row.recovery_address ? String(row.recovery_address) : null,
      deployed: Boolean(row.deployed),
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  }

  async getPasskeyWalletByAddress(walletAddress: string): Promise<PasskeyWalletRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM passkey_wallets WHERE wallet_address = $1 LIMIT 1`,
      [walletAddress],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      credentialId: String(row.credential_id),
      walletAddress: String(row.wallet_address),
      publicKeyHex: String(row.public_key_hex),
      saltHex: String(row.salt_hex),
      recoveryAddress: row.recovery_address ? String(row.recovery_address) : null,
      deployed: Boolean(row.deployed),
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  }

  async getProvenanceGraph(unitId: string): Promise<ProvenanceGraph> {
    const res = await this.pool.query(
      `SELECT id, unit_id, from_node, to_node, transition_type, tx_hash, block_time
       FROM unit_provenance_edges
       WHERE unit_id = $1
       ORDER BY block_time ASC, id ASC`,
      [unitId],
    );
    const edges: ProvenanceEdgeRecord[] = res.rows.map((row) => ({
      id: String(row.id),
      unitId: String(row.unit_id),
      fromNode: String(row.from_node),
      toNode: String(row.to_node),
      transitionType: String(row.transition_type),
      txHash: String(row.tx_hash),
      blockTime: new Date(String(row.block_time)).toISOString(),
    }));
    return buildProvenanceGraph(unitId, edges);
  }

  async getBrandAnalytics(brand: string): Promise<BrandBatchAnalytics[]> {
    const res = await this.pool.query(
      `SELECT
         b.batch_id,
         b.unit_count::bigint AS total_units,
         COUNT(DISTINCT u.unit_id)::bigint AS activated_units,
         COUNT(DISTINCT u.unit_id) FILTER (WHERE u.status = 'Recalled')::bigint AS recalled_units,
         COUNT(DISTINCT u.unit_id) FILTER (WHERE u.status = 'Flagged')::bigint AS flagged_units,
         COALESCE(SUM(u.duplicate_attempts), 0)::bigint AS duplicate_attempts,
         COUNT(DISTINCT u.unit_id) FILTER (WHERE u.scan_count > 50)::bigint AS suspicious_scan_units,
         COUNT(c.claim_id)::bigint AS claims_filed
       FROM batches b
       LEFT JOIN units u ON u.brand = b.brand AND u.batch_id = b.batch_id
       LEFT JOIN claims c ON c.unit_id = u.unit_id
       WHERE b.brand = $1
       GROUP BY b.batch_id, b.unit_count, b.created_at
       ORDER BY b.created_at DESC`,
      [brand],
    );
    return res.rows.map((row) => ({
      batchId: String(row.batch_id),
      totalUnits: Number(row.total_units),
      activatedUnits: Number(row.activated_units),
      recalledUnits: Number(row.recalled_units),
      flaggedUnits: Number(row.flagged_units),
      duplicateAttempts: Number(row.duplicate_attempts),
      suspiciousScanUnits: Number(row.suspicious_scan_units),
      claimsFiled: Number(row.claims_filed),
    }));
  }
}
