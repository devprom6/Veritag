import {
  Account,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { computeSerialHash, hexToBytes32, RegistryContract } from "@veritag/sdk";

export type VerificationStatus =
  | "AuthenticInactive"
  | "AuthenticActive"
  | "AlreadyClaimedWarning"
  | "Flagged"
  | "Recalled"
  | "Retired"
  | "Archived"
  | "Unknown";

export interface VerificationSummary {
  status: VerificationStatus;
  authentic: boolean;
  unitId: string;
  brand: {
    address: string;
    domain: string | null;
    verified: boolean;
  };
  batch: {
    batchId: string;
    merkleRoot: string;
    warrantyMonths: number;
    recalled: boolean;
  } | null;
  unit: {
    ownerAnonymized: string;
    status: string;
    activatedAt: number;
    warrantyExpiry: number;
    warrantyValid: boolean;
    claimsUsed: number;
    duplicateAttempts: number;
    ownershipTransfers: number;
  } | null;
  scanCount: number;
  suspiciousScanVolume: boolean;
  contractId: string;
  ledgerSequence: number | null;
  stateArchived?: boolean;
  ttlLedger?: number | null;
  chainRpcSimulated?: boolean;
  source: "soroban-rpc+api" | "soroban-rpc-direct" | "demo-preview";
}

export interface UnitTimelineEvent {
  id: string;
  type: string;
  ledger: number;
  txHash: string;
  finalized: boolean;
  createdAt: string;
  data: Record<string, unknown>;
}

export interface UnitClaimSummary {
  unitId: string;
  claimId: number;
  serviceCenter: string;
  outcome: string;
  reportHash: string;
  filedAt: number;
  resolvedAt: number | null;
}

export const PUBLIC_CONFIG = {
  apiUrl: process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000",
  contractId:
    process.env.NEXT_PUBLIC_REGISTRY_CONTRACT_ID ??
    "CCOY35YSS7ICXGYOSZOF4QXZP5OG2MFSEFXZUYJEFUUXG5HHZ3ZUZQND",
  accountFactoryContractId:
    process.env.NEXT_PUBLIC_ACCOUNT_FACTORY_CONTRACT_ID ??
    "CDIHHVXIPD4GGRJ24375YZ5T6LIIH4USUWA2WZ5VJAJ4KNL7LFMW63C4",
  rpcUrl: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL ?? "https://soroban-testnet.stellar.org",
  networkPassphrase:
    process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015",
};

export function createRegistryReadClient(): RegistryContract.Client {
  return new RegistryContract.Client({
    contractId: PUBLIC_CONFIG.contractId,
    networkPassphrase: PUBLIC_CONFIG.networkPassphrase,
    rpcUrl: PUBLIC_CONFIG.rpcUrl,
    allowHttp: PUBLIC_CONFIG.rpcUrl.startsWith("http://"),
  });
}

const PASSKEY_SOURCE_FALLBACK = "GCFGKLCBV5IGJYGRR7FJNU53HFV5674PMQNNJT6HRAFGUAHZ7V3ZELXR";

/**
 * Builds an unsigned Soroban contract invocation transaction XDR targeting `VeritagRegistry`
 * so a browser wallet (Freighter, Passkey Smart Account, or local Ed25519 signer) can sign
 * the transaction client-side before fee-bump sponsorship via `/v1/sponsor`.
 */
export function buildUnsignedRegistryTxXdr(params: {
  callerAddress: string;
  method: string;
  args?: xdr.ScVal[];
}): string {
  const sourceAddress = StrKey.isValidEd25519PublicKey(params.callerAddress)
    ? params.callerAddress
    : PASSKEY_SOURCE_FALLBACK;
  const source = new Account(sourceAddress, "0");
  const contract = new Contract(PUBLIC_CONFIG.contractId);
  const tx = new TransactionBuilder(source, {
    fee: "10000",
    networkPassphrase: PUBLIC_CONFIG.networkPassphrase,
  })
    .addOperation(contract.call(params.method, ...(params.args ?? [])))
    .setTimeout(300)
    .build();
  return tx.toXDR();
}

/**
 * Signs an unsigned Soroban transaction XDR with an Ed25519 secret key in the browser.
 */
export function signRegistryTxWithSecret(unsignedTxXdr: string, secret: string): string {
  const kp = Keypair.fromSecret(secret);
  const tx = TransactionBuilder.fromXDR(unsignedTxXdr, PUBLIC_CONFIG.networkPassphrase);
  tx.sign(kp);
  return tx.toXDR();
}

export async function fetchLatestLedgerSequence(timeoutMs = 1500): Promise<number | null> {
  try {
    const res = await fetch(PUBLIC_CONFIG.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestLedger",
      }),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { result?: { sequence?: number } };
    return typeof json.result?.sequence === "number" ? json.result.sequence : null;
  } catch {
    return null;
  }
}

export async function simulateDirectOnChainVerify(
  brand: string,
  batch: string,
  _serial: string,
): Promise<boolean> {
  if (PUBLIC_CONFIG.contractId === "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4") {
    return false;
  }
  try {
    const client = createRegistryReadClient();
    const tx = await client.get_batch({
      brand,
      batch_id: hexToBytes32(batch),
    });
    return Boolean(tx.result);
  } catch {
    return false;
  }
}

function buildDemoSummary(brand: string, batch: string, serial: string): VerificationSummary {
  const upper = serial.toUpperCase();
  const baseBrand = {
    address: brand,
    domain: "chronos-watches.swiss",
    verified: true,
  };
  const baseBatch = {
    batchId: batch,
    merkleRoot: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    warrantyMonths: 24,
    recalled: upper.includes("RECALL"),
  };

  if (upper.includes("FAKE") || upper.includes("UNKNOWN")) {
    return {
      status: "Unknown",
      authentic: false,
      unitId: "0".repeat(64),
      brand: { address: brand, domain: null, verified: false },
      batch: null,
      unit: null,
      scanCount: 1,
      suspiciousScanVolume: false,
      contractId: PUBLIC_CONFIG.contractId,
      ledgerSequence: null,
      source: "demo-preview",
    };
  }

  if (upper.includes("RECALL")) {
    return {
      status: "Recalled",
      authentic: true,
      unitId: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      brand: baseBrand,
      batch: { ...baseBatch, recalled: true },
      unit: null,
      scanCount: 14,
      suspiciousScanVolume: false,
      contractId: PUBLIC_CONFIG.contractId,
      ledgerSequence: null,
      source: "demo-preview",
    };
  }

  if (upper.includes("DUP") || upper.includes("CLONE")) {
    const now = Math.floor(Date.now() / 1000);
    return {
      status: "AlreadyClaimedWarning",
      authentic: true,
      unitId: "a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff",
      brand: baseBrand,
      batch: baseBatch,
      unit: {
        ownerAnonymized: "GD7Q2...9X4K",
        status: "Active",
        activatedAt: now - 86_400 * 40,
        warrantyExpiry: now + 86_400 * 680,
        warrantyValid: true,
        claimsUsed: 0,
        duplicateAttempts: 3,
        ownershipTransfers: 0,
      },
      scanCount: 412,
      suspiciousScanVolume: true,
      contractId: PUBLIC_CONFIG.contractId,
      ledgerSequence: null,
      source: "demo-preview",
    };
  }

  if (upper.includes("ACTIVE") || upper.includes("OWNED")) {
    const now = Math.floor(Date.now() / 1000);
    return {
      status: "AuthenticActive",
      authentic: true,
      unitId: "55aa66bb77cc88dd99ee00ff112233445566778899aabbccddeeff0011223344",
      brand: baseBrand,
      batch: baseBatch,
      unit: {
        ownerAnonymized: "GB9M4...2P8W",
        status: "Active",
        activatedAt: now - 86_400 * 90,
        warrantyExpiry: now + 86_400 * 630,
        warrantyValid: true,
        claimsUsed: 1,
        duplicateAttempts: 0,
        ownershipTransfers: 1,
      },
      scanCount: 4,
      suspiciousScanVolume: false,
      contractId: PUBLIC_CONFIG.contractId,
      ledgerSequence: null,
      source: "demo-preview",
    };
  }

  if (upper.includes("ARCHIVED")) {
    return {
      status: "Archived",
      authentic: true,
      unitId: "88bb99cc00dd11ee22ff33445566778899aabbccddeeff001122334455667788",
      brand: baseBrand,
      batch: baseBatch,
      unit: null,
      scanCount: 2,
      suspiciousScanVolume: false,
      contractId: PUBLIC_CONFIG.contractId,
      ledgerSequence: null,
      stateArchived: true,
      ttlLedger: 0,
      source: "demo-preview",
    };
  }

  return {
    status: "AuthenticInactive",
    authentic: true,
    unitId: "7c4a8d09ca3762af61e59520943dc26494f8941b00112233445566778899aabb",
    brand: baseBrand,
    batch: baseBatch,
    unit: null,
    scanCount: 1,
    suspiciousScanVolume: false,
    contractId: PUBLIC_CONFIG.contractId,
    ledgerSequence: null,
    source: "demo-preview",
  };
}

/**
 * Builds an unsigned Soroban `RestoreFootprintOp` transaction XDR so a connected wallet
 * or fee-sponsoring backend can restore expired persistent contract state.
 */
export function buildRestoreFootprintTxXdr(callerAddress: string): string {
  const sourceAddress = StrKey.isValidEd25519PublicKey(callerAddress)
    ? callerAddress
    : PASSKEY_SOURCE_FALLBACK;
  const source = new Account(sourceAddress, "0");
  const tx = new TransactionBuilder(source, {
    fee: "10000",
    networkPassphrase: PUBLIC_CONFIG.networkPassphrase,
  })
    .addOperation(Operation.restoreFootprint({}))
    .setTimeout(300)
    .build();
  return tx.toXDR();
}

/**
 * Triggers on-chain Soroban persistent state restoration via the Veritag sponsor/restore API.
 */
export async function restoreOnChainRecord(params: {
  brand: string;
  batchId: string;
  serial: string;
  unitId?: string;
  callerAddress?: string;
  signedTxXdr?: string;
}): Promise<{ ok: boolean; txHash?: string; error?: string }> {
  try {
    const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = (await res.json().catch(() => ({}))) as {
      txHash?: string;
      sponsoredTxHash?: string;
      error?: string;
    };
    if (!res.ok) {
      return {
        ok: false,
        error: data.error ?? `Restore failed (${res.status} ${res.statusText})`,
      };
    }
    return {
      ok: true,
      txHash: data.txHash ?? data.sponsoredTxHash,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Unable to reach restore endpoint",
    };
  }
}

function isTtlExpired(ttlLedger: number | null | undefined, ledgerSequence: number | null): boolean {
  if (typeof ttlLedger !== "number") return false;
  if (ttlLedger <= 0) return true;
  return ledgerSequence !== null && ttlLedger <= ledgerSequence;
}

export async function verifyProduct(
  brand: string,
  batch: string,
  serial: string,
): Promise<VerificationSummary> {
  const ledgerPromise = fetchLatestLedgerSequence();
  const rpcSimPromise = simulateDirectOnChainVerify(brand, batch, serial);

  try {
    const res = await fetch(
      `${PUBLIC_CONFIG.apiUrl}/v1/verify/${encodeURIComponent(brand)}/${encodeURIComponent(batch)}/${encodeURIComponent(serial)}`,
      { cache: "no-store", signal: AbortSignal.timeout(2000) },
    );
    if (res.ok) {
      const data = (await res.json()) as Omit<VerificationSummary, "ledgerSequence" | "source"> & {
        archived?: boolean;
      };
      const [ledgerSequence, chainRpcSimulated] = await Promise.all([
        ledgerPromise,
        rpcSimPromise,
      ]);
      const stateArchived =
        Boolean(data.stateArchived ?? data.archived) ||
        data.status === "Archived" ||
        isTtlExpired(data.ttlLedger, ledgerSequence);

      return {
        ...data,
        status: stateArchived ? "Archived" : data.status,
        stateArchived,
        ttlLedger: data.ttlLedger ?? null,
        ledgerSequence,
        chainRpcSimulated,
        source: "soroban-rpc+api",
      };
    }

    const errBody = (await res.json().catch(() => null)) as {
      stateArchived?: boolean;
      archived?: boolean;
      ttlLedger?: number;
      error?: string;
    } | null;
    const isArchivedErr =
      res.status === 410 ||
      Boolean(errBody?.stateArchived ?? errBody?.archived) ||
      (typeof errBody?.error === "string" && /archived|ttl/i.test(errBody.error));

    if (isArchivedErr) {
      const [ledgerSequence, chainRpcSimulated] = await Promise.all([
        ledgerPromise,
        rpcSimPromise,
      ]);
      return {
        status: "Archived",
        authentic: true,
        unitId: "0".repeat(64),
        brand: { address: brand, domain: null, verified: false },
        batch: null,
        unit: null,
        scanCount: 0,
        suspiciousScanVolume: false,
        contractId: PUBLIC_CONFIG.contractId,
        ledgerSequence,
        stateArchived: true,
        ttlLedger: errBody?.ttlLedger ?? 0,
        chainRpcSimulated,
        source: "soroban-rpc+api",
      };
    }
  } catch {
    // Offline or demo preview mode when backend is not running locally
  }

  const demo = buildDemoSummary(brand, batch, serial);
  demo.ledgerSequence = await ledgerPromise;
  demo.chainRpcSimulated = await rpcSimPromise;
  return demo;
}

export async function fetchUnitTimeline(unitId: string): Promise<{
  claims: UnitClaimSummary[];
  timeline: UnitTimelineEvent[];
}> {
  try {
    const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/units/${encodeURIComponent(unitId)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        claims: UnitClaimSummary[];
        timeline: UnitTimelineEvent[];
      };
      return {
        claims: data.claims ?? [],
        timeline: data.timeline ?? [],
      };
    }
  } catch {
    // Offline fallback
  }
  return { claims: [], timeline: [] };
}

export function getFileDownloadUrl(hash: string): string {
  return `${PUBLIC_CONFIG.apiUrl}/v1/files/${encodeURIComponent(hash)}`;
}

export interface Gs1ResolutionResult {
  gtin: string;
  serial: string;
  brandAddress: string;
  brandDomain: string;
  batchId: string;
  redirectPath: string;
  source: "api" | "demo-fallback";
}

const DEMO_GS1_BRAND = "GB7TAYRUZGE6TVT7NHP5SMIZRNQA6PLM423EYISAOAP3MKYIQMVYP2JO";
const DEMO_GS1_BATCH = "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b";

/**
 * Validates standard GS1 GTIN lengths (GTIN-8, GTIN-12, GTIN-13, GTIN-14)
 * and verifies the GS1 Mod-10 check digit.
 */
export function isValidGtinFormat(gtin: string): boolean {
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(gtin)) {
    return false;
  }
  const digits = gtin.split("").map((ch) => Number(ch));
  const checkDigit = digits[digits.length - 1]!;
  let sum = 0;
  for (let i = digits.length - 2, posFromRight = 1; i >= 0; i--, posFromRight++) {
    const weight = posFromRight % 2 === 1 ? 3 : 1;
    sum += digits[i]! * weight;
  }
  const expectedCheckDigit = (10 - (sum % 10)) % 10;
  return checkDigit === expectedCheckDigit;
}

/**
 * Resolves a GS1 Digital Link (/01/{gtin}/21/{serial}?10={lot}) to the corresponding Veritag
 * brand/batch/serial verification portal path.
 */
export async function resolveGs1DigitalLink(
  gtin: string,
  serial: string,
  lot?: string,
): Promise<Gs1ResolutionResult | null> {
  const cleanGtin = gtin.trim();
  const cleanSerial = serial.trim();
  const cleanLot = lot?.trim();
  if (!isValidGtinFormat(cleanGtin) || !cleanSerial) {
    return null;
  }

  const lotQuery = cleanLot ? `?10=${encodeURIComponent(cleanLot)}` : "";

  try {
    const res = await fetch(
      `${PUBLIC_CONFIG.apiUrl}/v1/gs1/01/${encodeURIComponent(cleanGtin)}/21/${encodeURIComponent(cleanSerial)}${lotQuery}`,
      { cache: "no-store", signal: AbortSignal.timeout(2000) },
    );
    if (res.status === 404) {
      return null;
    }
    if (res.ok) {
      const data = (await res.json()) as {
        brandAddress?: string;
        brand?: string;
        brandDomain?: string;
        domain?: string;
        batchId?: string;
      };
      const brandAddress = data.brandAddress ?? data.brand;
      const batchId = data.batchId ?? (cleanLot || DEMO_GS1_BATCH);
      if (brandAddress) {
        return {
          gtin: cleanGtin,
          serial: cleanSerial,
          brandAddress,
          brandDomain: data.brandDomain ?? data.domain ?? brandAddress,
          batchId,
          redirectPath: `/v/${encodeURIComponent(brandAddress)}/${encodeURIComponent(batchId)}/${encodeURIComponent(cleanSerial)}`,
          source: "api",
        };
      }
    }
  } catch {
    // Fall back to deterministic demo brand mapping when backend is offline
  }

  const fallbackBatch = cleanLot || DEMO_GS1_BATCH;
  return {
    gtin: cleanGtin,
    serial: cleanSerial,
    brandAddress: DEMO_GS1_BRAND,
    brandDomain: "chronos-watches.swiss",
    batchId: fallbackBatch,
    redirectPath: `/v/${encodeURIComponent(DEMO_GS1_BRAND)}/${encodeURIComponent(fallbackBatch)}/${encodeURIComponent(cleanSerial)}`,
    source: "demo-fallback",
  };
}

export interface InstalledWalletsStatus {
  freighter: boolean;
  xbull: boolean;
  albedo: boolean;
  passkey: boolean;
}

/**
 * Detects which Stellar browser wallet providers and WebAuthn passkeys are available.
 */
export function detectInstalledWallets(): InstalledWalletsStatus {
  if (typeof window === "undefined") {
    return { freighter: false, xbull: false, albedo: true, passkey: false };
  }
  const win = window as unknown as {
    freighterApi?: unknown;
    xBullSDK?: unknown;
    xbull?: unknown;
  };
  return {
    freighter: Boolean(win.freighterApi),
    xbull: Boolean(win.xBullSDK ?? win.xbull),
    albedo: true,
    passkey: typeof window.PublicKeyCredential !== "undefined",
  };
}

/**
 * Requests a public key from the Albedo popup wallet intent API.
 */
export async function requestAlbedoPublicKey(token: string): Promise<{ pubkey: string }> {
  const albedo =
    typeof window !== "undefined"
      ? (window as unknown as {
          albedo?: { publicKey?: (params: { token: string }) => Promise<{ pubkey: string }> };
        }).albedo
      : undefined;
  if (!albedo?.publicKey) {
    throw new Error("Albedo wallet provider is unavailable in this browser.");
  }
  return albedo.publicKey({ token });
}

/**
 * Signs a Soroban transaction XDR using the Albedo popup wallet intent API.
 */
export async function signTxWithAlbedo(
  xdr: string,
  network: "public" | "testnet",
): Promise<string> {
  const albedo =
    typeof window !== "undefined"
      ? (window as unknown as {
          albedo?: {
            tx?: (params: { xdr: string; network: string }) => Promise<{ signed_envelope_xdr: string }>;
          };
        }).albedo
      : undefined;
  if (!albedo?.tx) {
    throw new Error("Albedo wallet provider is unavailable in this browser.");
  }
  const res = await albedo.tx({ xdr, network });
  return res.signed_envelope_xdr;
}
