import { randomBytes, randomUUID } from "node:crypto";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  computeLeaf,
  computeSecretHash,
  computeSerialHash,
  computeUnitId,
  extractP256UncompressedPublicKey,
  hexToBytes32,
  sha256,
  verifyMerkleProof,
} from "@veritag/sdk";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { BackendConfig } from "../config.js";
import type { Repository, UnitRecord } from "../db/repository.js";
import {
  AuthService,
  type PasskeyAssertionInput,
  SlidingWindowRateLimiter,
} from "../services/auth.js";
import { buildProductionBatch, decryptSecret, encryptSecret } from "../services/merkle.js";
import { verifyNtag424Sun } from "../services/nfc.js";
import { formatPrintableExport, toCsvExport } from "../services/qr.js";
import type { RelayerService } from "../services/relayer.js";
import {
  type SorobanTransactionService,
  computeDeterministicPasskeyAddress,
} from "../services/soroban-tx.js";
import { verifyBrandDomainToml } from "../services/stellar-toml.js";
import type { ObjectStorageAdapter } from "../services/storage.js";
import type { TtlMaintenanceWorker } from "../services/ttl-worker.js";

const SECONDS_PER_MONTH = 30 * 24 * 60 * 60;

export interface ApiDependencies {
  config: BackendConfig;
  repo: Repository;
  auth: AuthService;
  rateLimiter: SlidingWindowRateLimiter;
  storage: ObjectStorageAdapter;
  relayer: RelayerService;
  sorobanTx: SorobanTransactionService;
  ttlWorker: TtlMaintenanceWorker;
  tomlFetch?: typeof fetch;
}

type AppVariables = {
  callerAccount: string;
};

function getCallerIp(c: Context): string {
  return (
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    c.req.header("x-real-ip") ??
    "127.0.0.1"
  );
}

function anonymizeAddress(addr: string): string {
  if (addr.length <= 10) return addr;
  return `${addr.slice(0, 5)}...${addr.slice(-4)}`;
}

function computeUnitVerifyState(
  unit: UnitRecord,
  batch: { recalled: boolean } | null,
  nowSec: number,
): {
  effectiveStatus: UnitRecord["status"];
  warrantyValid: boolean;
  verifyState: string;
} {
  const recalled = Boolean(batch?.recalled);
  const effectiveStatus = recalled && unit.status === "Active" ? "Recalled" : unit.status;
  const warrantyValid =
    !recalled && effectiveStatus === "Active" && nowSec <= unit.warrantyExpiry;
  const verifyState =
    effectiveStatus === "Recalled"
      ? "Recalled"
      : effectiveStatus === "Flagged"
        ? "Flagged"
        : effectiveStatus === "Retired"
          ? "Retired"
          : unit.duplicateAttempts > 0
            ? "AlreadyClaimedWarning"
            : "AuthenticActive";
  return { effectiveStatus, warrantyValid, verifyState };
}

function renderMarketplaceBadgeSvg(unitId: string, status: string): string {
  const color =
    status === "AuthenticActive"
      ? "#16a34a"
      : status === "Recalled" || status === "Flagged"
        ? "#dc2626"
        : "#d97706";
  const shortId = `${unitId.slice(0, 6)}...${unitId.slice(-4)}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="32" role="img" aria-label="Veritag: ${status}">`,
    `<rect width="240" height="32" rx="6" fill="#0f172a"/>`,
    `<rect x="108" width="132" height="32" rx="6" fill="${color}"/>`,
    `<text x="12" y="21" fill="#f8fafc" font-family="ui-sans-serif,system-ui,sans-serif" font-size="12" font-weight="600">Veritag ${shortId}</text>`,
    `<text x="118" y="21" fill="#ffffff" font-family="ui-sans-serif,system-ui,sans-serif" font-size="12" font-weight="700">${status}</text>`,
    `</svg>`,
  ].join("");
}

export function createV1Router(deps: ApiDependencies): Hono<{ Variables: AppVariables }> {
  const router = new Hono<{ Variables: AppVariables }>();

  const adminAccounts = new Set<string>(
    (deps.config.adminAccounts ?? [])
      .map((account) => account.trim())
      .filter((account) => account.length > 0),
  );
  const registryAdminSecret = deps.config.registryAdminSecret;
  if (
    registryAdminSecret &&
    registryAdminSecret !== "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4" &&
    StrKey.isValidEd25519SecretSeed(registryAdminSecret)
  ) {
    adminAccounts.add(Keypair.fromSecret(registryAdminSecret).publicKey());
  }

  const requireAuth = async (
    c: Context<{ Variables: AppVariables }>,
    next: () => Promise<void>,
  ) => {
    const authHeader = c.req.header("authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return c.json({ error: "Missing or invalid Authorization header" }, 401);
    }
    try {
      const payload = deps.auth.verifyToken(authHeader.slice("Bearer ".length));
      c.set("callerAccount", payload.sub);
      await next();
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Unauthorized" },
        401,
      );
    }
  };

  const requireAdmin = async (
    c: Context<{ Variables: AppVariables }>,
    next: () => Promise<void>,
  ) => {
    const callerAccount = c.get("callerAccount");
    if (!callerAccount || !adminAccounts.has(callerAccount)) {
      return c.json({ error: "Forbidden" }, 403);
    }
    await next();
  };

  const rateLimitWrite = (bucketPrefix: string) => {
    return async (c: Context<{ Variables: AppVariables }>, next: () => Promise<void>) => {
      const caller = c.get("callerAccount") || getCallerIp(c);
      const decision = deps.rateLimiter.check(`${bucketPrefix}:${caller}`);
      c.header("X-RateLimit-Limit", String(decision.limit));
      c.header("X-RateLimit-Remaining", String(decision.remaining));
      c.header("X-RateLimit-Reset", String(decision.resetAtSec));
      if (!decision.allowed) {
        return c.json({ error: "RateLimitExceeded" }, 429);
      }
      await next();
    };
  };

  const optionalPartnerAuth = (bucketPrefix: string) => {
    return async (c: Context<{ Variables: AppVariables }>, next: () => Promise<void>) => {
      const rawKey = c.req.header("x-api-key")?.trim();
      if (rawKey) {
        const keyHash = sha256(rawKey).toString("hex");
        const apiKey = await deps.repo.getApiKeyByHash(keyHash);
        if (!apiKey || !apiKey.active) {
          return c.json({ error: "InvalidApiKey" }, 401);
        }
        const decision = deps.rateLimiter.check(
          `${bucketPrefix}:partner:${apiKey.id}`,
          Date.now(),
          apiKey.rateLimitPerMin,
        );
        c.header("X-RateLimit-Limit", String(decision.limit));
        c.header("X-RateLimit-Remaining", String(decision.remaining));
        c.header("X-RateLimit-Reset", String(decision.resetAtSec));
        if (!decision.allowed) {
          return c.json({ error: "RateLimitExceeded" }, 429);
        }
        await next();
        return;
      }

      const decision = deps.rateLimiter.check(`${bucketPrefix}:${getCallerIp(c)}`);
      c.header("X-RateLimit-Limit", String(decision.limit));
      c.header("X-RateLimit-Remaining", String(decision.remaining));
      c.header("X-RateLimit-Reset", String(decision.resetAtSec));
      if (!decision.allowed) {
        return c.json({ error: "RateLimitExceeded" }, 429);
      }
      await next();
    };
  };

  const sponsorOptionalClientTx = async (
    signedTxXdr: string | undefined,
    callerAccount: string,
    callerIp: string,
  ): Promise<{ sponsoredTxHash: string; feeBumpTxXdr: string } | null> => {
    if (!signedTxXdr) return null;
    const sponsored = await deps.relayer.sponsorFeeBump({
      innerTxXdr: signedTxXdr,
      callerAccount,
      callerIp,
    });
    const submission = await deps.sorobanTx.submitSponsoredEnvelope(sponsored.feeBumpTxXdr);
    return {
      sponsoredTxHash: submission.txHash,
      feeBumpTxXdr: sponsored.feeBumpTxXdr,
    };
  };

  // ---------------------------------------------------------------------------
  // Authentication (SEP-10 Ed25519 + Soroban secp256r1 Passkey Smart Accounts)
  // ---------------------------------------------------------------------------

  router.post("/auth/challenge", rateLimitWrite("auth-challenge"), async (c) => {
    const schema = z.object({ account: z.string().min(56) });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid account", details: parsed.error.flatten() }, 400);
    }
    try {
      const challenge = deps.auth.createChallenge(parsed.data.account);
      return c.json(challenge);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Bad request" }, 400);
    }
  });

  router.post("/auth/verify", rateLimitWrite("auth-verify"), async (c) => {
    const schema = z.object({
      nonce: z.string().min(8),
      signature: z.string().min(16),
      passkeyAssertion: z
        .object({
          publicKeyHex: z.string().min(128).optional(),
          authenticatorDataHex: z.string().optional(),
          clientDataJsonBase64: z.string().optional(),
        })
        .optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid payload", details: parsed.error.flatten() }, 400);
    }
    try {
      const pending = deps.auth.peekChallenge(parsed.data.nonce);
      let assertion: PasskeyAssertionInput | undefined = parsed.data.passkeyAssertion
        ? {
            publicKeyHex: parsed.data.passkeyAssertion.publicKeyHex ?? "",
            authenticatorDataHex: parsed.data.passkeyAssertion.authenticatorDataHex,
            clientDataJsonBase64: parsed.data.passkeyAssertion.clientDataJsonBase64,
          }
        : undefined;

      if (pending?.account.startsWith("C")) {
        const registeredWallet = await deps.repo.getPasskeyWalletByAddress(pending.account);
        if (registeredWallet) {
          if (
            assertion?.publicKeyHex &&
            assertion.publicKeyHex.toLowerCase() !== registeredWallet.publicKeyHex.toLowerCase()
          ) {
            return c.json({ error: "PasskeyPublicKeyMismatch" }, 401);
          }
          assertion = {
            ...assertion,
            publicKeyHex: registeredWallet.publicKeyHex,
          };
        }
      }

      const token = deps.auth.verifyChallenge(
        parsed.data.nonce,
        parsed.data.signature,
        3600,
        assertion?.publicKeyHex ? assertion : undefined,
      );
      return c.json({ token });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Unauthorized" }, 401);
    }
  });

  // ---------------------------------------------------------------------------
  // Passkey Smart Account Wallet Factory & Lookup
  // ---------------------------------------------------------------------------

  router.post("/wallets/passkey", rateLimitWrite("passkey-wallet"), async (c) => {
    const schema = z.object({
      credentialId: z.string().min(4).max(512),
      publicKeyHex: z.string().min(128).max(256),
      recoveryAddress: z.string().min(56).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid passkey wallet payload", details: parsed.error.flatten() }, 400);
    }

    const existingWallet = await deps.repo.getPasskeyWallet(parsed.data.credentialId);
    if (existingWallet) {
      return c.json({ error: "PasskeyWalletExists" }, 409);
    }

    let pubKeyBuf: Buffer;
    try {
      pubKeyBuf = extractP256UncompressedPublicKey(Buffer.from(parsed.data.publicKeyHex, "hex"));
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "InvalidPasskeyPublicKey" },
        400,
      );
    }

    const { walletAddress, salt } = computeDeterministicPasskeyAddress(
      deps.config.accountFactoryContractId,
      parsed.data.credentialId,
      deps.config.networkPassphrase,
    );

    const deployReceipt = await deps.sorobanTx.relayContractCall({
      contractId: deps.config.accountFactoryContractId,
      method: "deploy",
      args: [
        xdr.ScVal.scvBytes(salt),
        xdr.ScVal.scvBytes(Buffer.from(parsed.data.credentialId, "utf8")),
        xdr.ScVal.scvBytes(pubKeyBuf),
        parsed.data.recoveryAddress
          ? xdr.ScVal.scvVec([Address.fromString(parsed.data.recoveryAddress).toScVal()])
          : xdr.ScVal.scvVec([]),
      ],
    });

    const record = {
      credentialId: parsed.data.credentialId,
      walletAddress,
      publicKeyHex: pubKeyBuf.toString("hex"),
      saltHex: salt.toString("hex"),
      recoveryAddress: parsed.data.recoveryAddress ?? null,
      deployed: true,
      createdAt: new Date().toISOString(),
    };
    await deps.repo.upsertPasskeyWallet(record);

    return c.json({ wallet: record, deployTxHash: deployReceipt.txHash }, 201);
  });

  router.get("/wallets/passkey/:credentialId", async (c) => {
    const credentialId = c.req.param("credentialId");
    const wallet = await deps.repo.getPasskeyWallet(credentialId);
    if (!wallet) {
      return c.json({ error: "PasskeyWalletNotFound" }, 404);
    }
    return c.json({ wallet });
  });

  // ---------------------------------------------------------------------------
  // Brand Onboarding, stellar.toml Domain Verification & Service Centers
  // ---------------------------------------------------------------------------

  router.get("/brands/me", requireAuth, async (c) => {
    const caller = c.get("callerAccount");
    const [brand, serviceCenters, batches] = await Promise.all([
      deps.repo.getBrand(caller),
      deps.repo.listBrandServiceCenters(caller),
      deps.repo.listBrandBatches(caller),
    ]);
    return c.json({
      brand,
      serviceCenters,
      batchCount: batches.length,
    });
  });

  router.post("/brands/register", requireAuth, rateLimitWrite("brand-write"), async (c) => {
    const schema = z.object({
      domain: z.string().min(3).max(253),
      signedTxXdr: z.string().min(16).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid brand payload", details: parsed.error.flatten() }, 400);
    }
    const caller = c.get("callerAccount");
    const existing = await deps.repo.getBrand(caller);
    const verified =
      existing && existing.domain === parsed.data.domain ? existing.verified : false;

    const sponsored = await sponsorOptionalClientTx(
      parsed.data.signedTxXdr,
      caller,
      getCallerIp(c),
    );

    await deps.repo.upsertBrand({
      address: caller,
      admin: caller,
      domain: parsed.data.domain,
      verified,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    });
    return c.json(
      {
        address: caller,
        domain: parsed.data.domain,
        verified,
        ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
      },
      201,
    );
  });

  router.post("/brands/verify-domain", requireAuth, rateLimitWrite("brand-write"), async (c) => {
    const caller = c.get("callerAccount");
    const brand = await deps.repo.getBrand(caller);
    if (!brand) {
      return c.json({ error: "BrandNotFound" }, 404);
    }

    const tomlCheck = await verifyBrandDomainToml({
      domain: brand.domain,
      brandAddress: caller,
      fetchImpl: deps.tomlFetch,
    });

    if (!tomlCheck.verified) {
      return c.json(
        {
          verified: false,
          domain: brand.domain,
          error: tomlCheck.error ?? "DomainVerificationFailed",
        },
        422,
      );
    }

    await deps.repo.upsertBrand({ ...brand, verified: true });

    const txReceipt = await deps.sorobanTx.relayContractCall({
      contractId: deps.config.registryContractId,
      method: "verify_brand",
      args: [Address.fromString(caller).toScVal(), xdr.ScVal.scvBool(true)],
      useAdminSigner: true,
    });

    return c.json({
      verified: true,
      domain: brand.domain,
      matchedField: tomlCheck.matchedField,
      txHash: txReceipt.txHash,
    });
  });

  router.post("/brands/service-centers", requireAuth, rateLimitWrite("brand-write"), async (c) => {
    const schema = z.object({
      serviceCenter: z.string().min(56),
      authorized: z.boolean().default(true),
      signedTxXdr: z.string().min(16).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid payload", details: parsed.error.flatten() }, 400);
    }
    const caller = c.get("callerAccount");
    const brand = await deps.repo.getBrand(caller);
    if (!brand || !brand.verified) {
      return c.json({ error: "BrandNotVerified" }, 403);
    }
    const sponsored = await sponsorOptionalClientTx(
      parsed.data.signedTxXdr,
      caller,
      getCallerIp(c),
    );
    await deps.repo.setServiceCenter(caller, parsed.data.serviceCenter, parsed.data.authorized);
    return c.json({
      brand: caller,
      serviceCenter: parsed.data.serviceCenter,
      authorized: parsed.data.authorized,
      ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Public Verification & Unit Timeline
  // ---------------------------------------------------------------------------

  router.get("/verify/:brand/:batch/:serial", async (c) => {
    const brandAddr = c.req.param("brand");
    const batchIdHex = c.req.param("batch");
    const serial = c.req.param("serial");

    let batchIdBuf: Buffer;
    try {
      batchIdBuf = hexToBytes32(batchIdHex);
    } catch {
      return c.json({ error: "Invalid 32-byte hex batch ID" }, 400);
    }

    const serialHashBuf = computeSerialHash(serial);
    const serialHashHex = serialHashBuf.toString("hex");
    let unitIdHex: string;
    try {
      unitIdHex = computeUnitId(brandAddr, batchIdBuf, serialHashBuf).toString("hex");
    } catch {
      return c.json({ error: "Invalid Stellar brand address" }, 400);
    }

    const ipHash = sha256(getCallerIp(c)).toString("hex");
    const uaHash = sha256(c.req.header("user-agent") ?? "unknown").toString("hex");
    const scanCount = await deps.repo.recordScan(unitIdHex, ipHash, uaHash);

    const [brand, batch, provision, unit, events] = await Promise.all([
      deps.repo.getBrand(brandAddr),
      deps.repo.getBatch(brandAddr, batchIdHex),
      deps.repo.getBatchUnitBySerialHash(brandAddr, batchIdHex, serialHashHex),
      deps.repo.getUnit(unitIdHex),
      deps.repo.getUnitEvents(unitIdHex),
    ]);

    if (!batch) {
      return c.json({
        status: "Unknown",
        authentic: false,
        unitId: unitIdHex,
        brandVerified: Boolean(brand?.verified),
        scanCount,
        contractId: deps.config.registryContractId,
      });
    }

    const nowSec = Math.floor(Date.now() / 1000);

    if (unit) {
      const effectiveStatus =
        batch.recalled && unit.status === "Active" ? "Recalled" : unit.status;
      const warrantyValid =
        !batch.recalled && effectiveStatus === "Active" && nowSec <= unit.warrantyExpiry;

      const verifyState =
        effectiveStatus === "Recalled"
          ? "Recalled"
          : effectiveStatus === "Flagged"
            ? "Flagged"
            : effectiveStatus === "Retired"
              ? "Retired"
              : unit.duplicateAttempts > 0
                ? "AlreadyClaimedWarning"
                : "AuthenticActive";

      const transferCount = events.filter((e) => e.type === "unit_transferred").length;

      return c.json({
        status: verifyState,
        authentic: effectiveStatus !== "Flagged",
        unitId: unitIdHex,
        brand: {
          address: brandAddr,
          domain: brand?.domain ?? null,
          verified: Boolean(brand?.verified),
        },
        batch: {
          batchId: batch.batchId,
          merkleRoot: batch.merkleRoot,
          warrantyMonths: batch.warrantyMonths,
          recalled: batch.recalled,
        },
        unit: {
          ownerAnonymized: anonymizeAddress(unit.owner),
          status: effectiveStatus,
          activatedAt: unit.activatedAt,
          warrantyExpiry: unit.warrantyExpiry,
          warrantyValid,
          claimsUsed: unit.claimsUsed,
          duplicateAttempts: unit.duplicateAttempts,
          ownershipTransfers: transferCount,
        },
        scanCount,
        suspiciousScanVolume: scanCount > 50,
        contractId: deps.config.registryContractId,
      });
    }

    if (!provision) {
      return c.json({
        status: "Unknown",
        authentic: false,
        unitId: unitIdHex,
        brandVerified: Boolean(brand?.verified),
        scanCount,
        contractId: deps.config.registryContractId,
      });
    }

    return c.json({
      status: batch.recalled ? "Recalled" : "AuthenticInactive",
      authentic: true,
      unitId: unitIdHex,
      brand: {
        address: brandAddr,
        domain: brand?.domain ?? null,
        verified: Boolean(brand?.verified),
      },
      batch: {
        batchId: batch.batchId,
        merkleRoot: batch.merkleRoot,
        warrantyMonths: batch.warrantyMonths,
        recalled: batch.recalled,
      },
      proof: provision.proof,
      serialHash: provision.serialHash,
      scanCount,
      suspiciousScanVolume: scanCount > 50,
      contractId: deps.config.registryContractId,
    });
  });

  router.get("/units/:unitId", async (c) => {
    const unitId = c.req.param("unitId");
    const [unit, claims, events] = await Promise.all([
      deps.repo.getUnit(unitId),
      deps.repo.listUnitClaims(unitId),
      deps.repo.getUnitEvents(unitId),
    ]);

    if (!unit) {
      return c.json({ error: "UnitNotFound" }, 404);
    }

    const batch = await deps.repo.getBatch(unit.brand, unit.batchId);
    const nowSec = Math.floor(Date.now() / 1000);
    const effectiveStatus =
      batch?.recalled && unit.status === "Active" ? "Recalled" : unit.status;
    const warrantyValid =
      !batch?.recalled && effectiveStatus === "Active" && nowSec <= unit.warrantyExpiry;

    return c.json({
      unit: {
        ...unit,
        status: effectiveStatus,
        warrantyValid,
        ownerAnonymized: anonymizeAddress(unit.owner),
      },
      claims,
      timeline: events,
    });
  });

  router.get("/owners/:owner/units", requireAuth, async (c) => {
    const owner = c.req.param("owner");
    if (c.get("callerAccount") !== owner) {
      return c.json({ error: "Forbidden" }, 403);
    }
    const units = await deps.repo.listOwnerUnits(owner);
    return c.json({ units });
  });

  // ---------------------------------------------------------------------------
  // Brand Production Batches, Printing Export & Recalls
  // ---------------------------------------------------------------------------

  router.get("/brands/batches", requireAuth, async (c) => {
    const caller = c.get("callerAccount");
    const batches = await deps.repo.listBrandBatches(caller);
    return c.json({ batches });
  });

  router.post("/brands/batches", requireAuth, rateLimitWrite("brand-write"), async (c) => {
    const caller = c.get("callerAccount");
    const brand = await deps.repo.getBrand(caller);
    if (!brand) {
      return c.json({ error: "BrandNotFound" }, 404);
    }
    if (!brand.verified) {
      return c.json({ error: "BrandNotVerified" }, 403);
    }

    const schema = z.object({
      batchCode: z.string().min(2).max(128),
      warrantyMonths: z.number().int().min(0).max(240),
      productMeta: z.union([z.string().min(1), z.record(z.unknown())]),
      count: z.number().int().min(1).max(50_000).optional(),
      serials: z.array(z.string().min(1)).max(50_000).optional(),
      signedTxXdr: z.string().min(16).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid batch parameters", details: parsed.error.flatten() }, 400);
    }

    try {
      const sponsored = await sponsorOptionalClientTx(
        parsed.data.signedTxXdr,
        caller,
        getCallerIp(c),
      );
      const built = buildProductionBatch({
        brand: caller,
        batchCode: parsed.data.batchCode,
        warrantyMonths: parsed.data.warrantyMonths,
        productMeta: parsed.data.productMeta,
        count: parsed.data.count,
        serials: parsed.data.serials,
        encryptionKeySecret: deps.config.batchEncryptionKey,
      });

      await deps.repo.insertBatch(built.batch, built.units);
      return c.json(
        {
          batch: built.batch,
          ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
          contractCall: {
            contractId: deps.config.registryContractId,
            method: "commit_batch",
            args: {
              brand: caller,
              batch_id: built.batch.batchId,
              merkle_root: built.batch.merkleRoot,
              warranty_months: built.batch.warrantyMonths,
              product_meta_hash: built.batch.productMetaHash,
              unit_count: built.batch.unitCount,
              expires_at: null,
              metadata_cid: null,
              warranty_transfer_policy: "Full",
            },
          },
        },
        201,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "BatchCreationFailed";
      const status = message === "BatchExists" ? 409 : 400;
      return c.json({ error: message }, status);
    }
  });

  router.get("/brands/batches/:id/export", requireAuth, async (c) => {
    const caller = c.get("callerAccount");
    const batchId = c.req.param("id") ?? "";
    const format = c.req.query("format") ?? "json";
    const purgeAfterExport = c.req.query("purge") === "true";
    const includeQrSvg = c.req.query("qrSvg") !== "false";

    const batch = await deps.repo.getBatch(caller, batchId);
    if (!batch) {
      return c.json({ error: "BatchNotFound" }, 404);
    }

    const units = await deps.repo.getBatchUnits(caller, batchId);
    try {
      const printable = formatPrintableExport(
        units,
        deps.config.appBaseUrl,
        deps.config.batchEncryptionKey,
        includeQrSvg,
      );

      if (purgeAfterExport) {
        await deps.repo.purgeBatchSecrets(caller, batchId);
      }

      if (format === "csv") {
        const csv = toCsvExport(printable);
        return c.text(csv, 200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="batch-${batchId.slice(0, 12)}.csv"`,
        });
      }

      return c.json({
        batchId,
        merkleRoot: batch.merkleRoot,
        unitCount: printable.length,
        secretsPurged: purgeAfterExport,
        units: printable,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "ExportFailed";
      return c.json({ error: msg }, msg === "SecretsAlreadyPurged" ? 410 : 400);
    }
  });

  router.post("/brands/recall", requireAuth, rateLimitWrite("brand-write"), async (c) => {
    const caller = c.get("callerAccount");
    const schema = z.discriminatedUnion("mode", [
      z.object({
        mode: z.literal("batch"),
        batchId: z.string().length(64),
        reason: z.string().min(3),
        signedTxXdr: z.string().min(16).optional(),
      }),
      z.object({
        mode: z.literal("unit"),
        unitId: z.string().length(64),
        reason: z.string().min(3),
        signedTxXdr: z.string().min(16).optional(),
      }),
    ]);

    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid recall request", details: parsed.error.flatten() }, 400);
    }

    const sponsored = await sponsorOptionalClientTx(
      parsed.data.signedTxXdr,
      caller,
      getCallerIp(c),
    );
    const reasonHash = sha256(parsed.data.reason).toString("hex");

    if (parsed.data.mode === "batch") {
      const batch = await deps.repo.getBatch(caller, parsed.data.batchId);
      if (!batch) {
        return c.json({ error: "BatchNotFound" }, 404);
      }
      await deps.repo.markBatchRecalled(caller, parsed.data.batchId, reasonHash);
      return c.json({
        recalled: true,
        batchId: parsed.data.batchId,
        reasonHash,
        ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
      });
    }

    const unit = await deps.repo.getUnit(parsed.data.unitId);
    if (!unit) {
      return c.json({ error: "UnitNotFound" }, 404);
    }
    if (unit.brand !== caller) {
      return c.json({ error: "NotAuthorized" }, 403);
    }

    await deps.repo.deleteTransferOffer(unit.unitId);
    await deps.repo.upsertUnit({ ...unit, status: "Flagged" });
    await deps.repo.appendEvent({
      id: `flag:${unit.unitId}:${Date.now()}`,
      unitId: unit.unitId,
      brand: unit.brand,
      batchId: unit.batchId,
      type: "unit_flagged",
      data: { reason_hash: reasonHash },
      ledger: Date.now(),
      txHash:
        sponsored?.sponsoredTxHash ??
        sha256(`flag:${unit.unitId}:${reasonHash}`).toString("hex"),
      finalized: true,
      createdAt: new Date().toISOString(),
    });
    return c.json({
      flagged: true,
      unitId: unit.unitId,
      reasonHash,
      ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Public Rate-Limited Unit Activation (First Sale / First Scan)
  // ---------------------------------------------------------------------------

  router.post("/activate", rateLimitWrite("activate"), async (c) => {
    const ip = getCallerIp(c);

    const schema = z.object({
      brand: z.string().min(56),
      batchId: z.string().length(64),
      serial: z.string().min(1),
      secret: z.string().min(1),
      firstOwner: z.string().min(56),
      proof: z.array(z.string().length(64)).optional(),
      signedTxXdr: z.string().min(16).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid activation payload", details: parsed.error.flatten() }, 400);
    }

    const { brand, batchId, serial, secret, firstOwner } = parsed.data;
    const batch = await deps.repo.getBatch(brand, batchId);
    if (!batch) {
      return c.json({ error: "BatchNotFound" }, 404);
    }
    if (batch.recalled) {
      return c.json({ error: "BatchRecalled" }, 409);
    }

    const serialHashBuf = computeSerialHash(serial);
    const secretHashBuf = computeSecretHash(secret);
    const leafBuf = computeLeaf(serialHashBuf, secretHashBuf);
    const batchIdBuf = hexToBytes32(batchId);
    const unitIdHex = computeUnitId(brand, batchIdBuf, serialHashBuf).toString("hex");

    const provision = await deps.repo.getBatchUnitBySerialHash(
      brand,
      batchId,
      serialHashBuf.toString("hex"),
    );
    const proofHexList = parsed.data.proof ?? provision?.proof ?? [];
    const proofBuffers = proofHexList.map((hex) => hexToBytes32(hex));

    if (!verifyMerkleProof(hexToBytes32(batch.merkleRoot), leafBuf, proofBuffers)) {
      return c.json({ error: "InvalidProof" }, 400);
    }

    const existingUnit = await deps.repo.getUnit(unitIdHex);
    if (existingUnit) {
      const updatedDuplicates = existingUnit.duplicateAttempts + 1;
      await deps.repo.upsertUnit({
        ...existingUnit,
        duplicateAttempts: updatedDuplicates,
      });
      await deps.repo.appendEvent({
        id: `dup:${unitIdHex}:${updatedDuplicates}`,
        unitId: unitIdHex,
        brand,
        batchId,
        type: "duplicate_attempt",
        data: { caller: firstOwner },
        ledger: Date.now(),
        txHash: sha256(`dup:${unitIdHex}:${updatedDuplicates}`).toString("hex"),
        finalized: true,
        createdAt: new Date().toISOString(),
      });
      return c.json(
        {
          error: "UnitAlreadyActivated",
          unitId: unitIdHex,
          duplicateAttempts: updatedDuplicates,
        },
        409,
      );
    }

    const sponsored = await sponsorOptionalClientTx(
      parsed.data.signedTxXdr,
      firstOwner,
      ip,
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const warrantyExpiry = nowSec + batch.warrantyMonths * SECONDS_PER_MONTH;

    const created: UnitRecord = {
      unitId: unitIdHex,
      brand,
      batchId,
      owner: firstOwner,
      status: "Active",
      activatedAt: nowSec,
      warrantyExpiry,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    };
    await deps.repo.upsertUnit(created);
    await deps.repo.appendEvent({
      id: `act:${unitIdHex}`,
      unitId: unitIdHex,
      brand,
      batchId,
      type: "unit_activated",
      data: { owner: firstOwner, warranty_expiry: warrantyExpiry },
      ledger: Date.now(),
      txHash: sponsored?.sponsoredTxHash ?? sha256(`act:${unitIdHex}`).toString("hex"),
      finalized: true,
      createdAt: new Date().toISOString(),
    });

    return c.json(
      {
        unitId: unitIdHex,
        owner: firstOwner,
        activatedAt: nowSec,
        warrantyExpiry,
        ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
      },
      201,
    );
  });

  // ---------------------------------------------------------------------------
  // Resale Ownership & Warranty Transfer
  // ---------------------------------------------------------------------------

  router.post("/transfer/offer", requireAuth, rateLimitWrite("transfer"), async (c) => {
    const caller = c.get("callerAccount");
    const schema = z.object({
      unitId: z.string().length(64),
      ttlSeconds: z.number().int().min(60).max(7 * 86_400).default(86_400),
      codeHash: z.string().length(64).optional(),
      signedTxXdr: z.string().min(16).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid offer payload", details: parsed.error.flatten() }, 400);
    }

    const unit = await deps.repo.getUnit(parsed.data.unitId);
    if (!unit) {
      return c.json({ error: "UnitNotFound" }, 404);
    }
    if (unit.owner !== caller) {
      return c.json({ error: "NotAuthorized" }, 403);
    }
    const batch = await deps.repo.getBatch(unit.brand, unit.batchId);
    if (batch?.recalled || unit.status === "Recalled") {
      return c.json({ error: "BatchRecalled" }, 409);
    }
    if (unit.status !== "Active") {
      return c.json({ error: `Unit${unit.status}` }, 409);
    }

    const sponsored = await sponsorOptionalClientTx(
      parsed.data.signedTxXdr,
      caller,
      getCallerIp(c),
    );

    const generatedCode = parsed.data.codeHash
      ? null
      : sha256(`${unit.unitId}:${Date.now()}:${Math.random()}`).toString("hex").slice(0, 16).toUpperCase();
    const codeHash =
      parsed.data.codeHash ?? sha256(generatedCode!).toString("hex");
    const expiresAt = Math.floor(Date.now() / 1000) + parsed.data.ttlSeconds;

    await deps.repo.setTransferOffer({
      unitId: unit.unitId,
      codeHash,
      expiresAt,
    });
    await deps.repo.appendEvent({
      id: `offer:${unit.unitId}:${expiresAt}`,
      unitId: unit.unitId,
      brand: unit.brand,
      batchId: unit.batchId,
      type: "transfer_offered",
      data: { code_hash: codeHash, expires_at: expiresAt },
      ledger: Date.now(),
      txHash:
        sponsored?.sponsoredTxHash ??
        sha256(`offer:${unit.unitId}:${expiresAt}`).toString("hex"),
      finalized: true,
      createdAt: new Date().toISOString(),
    });

    return c.json({
      unitId: unit.unitId,
      transferCode: generatedCode,
      codeHash,
      expiresAt,
      ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
    });
  });

  router.post("/transfer/redeem", requireAuth, rateLimitWrite("transfer"), async (c) => {
    const caller = c.get("callerAccount");
    const schema = z.object({
      unitId: z.string().length(64),
      code: z.string().min(4),
      signedTxXdr: z.string().min(16).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid redeem payload", details: parsed.error.flatten() }, 400);
    }

    const unit = await deps.repo.getUnit(parsed.data.unitId);
    if (!unit) {
      return c.json({ error: "UnitNotFound" }, 404);
    }
    const batch = await deps.repo.getBatch(unit.brand, unit.batchId);
    if (batch?.recalled || unit.status === "Recalled") {
      return c.json({ error: "BatchRecalled" }, 409);
    }
    if (unit.status !== "Active") {
      return c.json({ error: `Unit${unit.status}` }, 409);
    }

    const offer = await deps.repo.getTransferOffer(unit.unitId);
    if (!offer) {
      return c.json({ error: "TransferOfferNotFound" }, 404);
    }
    if (Math.floor(Date.now() / 1000) > offer.expiresAt) {
      return c.json({ error: "TransferOfferExpired" }, 410);
    }
    if (sha256(parsed.data.code).toString("hex") !== offer.codeHash) {
      return c.json({ error: "InvalidTransferCode" }, 400);
    }

    const sponsored = await sponsorOptionalClientTx(
      parsed.data.signedTxXdr,
      caller,
      getCallerIp(c),
    );

    const previousOwner = unit.owner;
    await deps.repo.deleteTransferOffer(unit.unitId);
    await deps.repo.upsertUnit({ ...unit, owner: caller });
    await deps.repo.appendEvent({
      id: `xfer:${unit.unitId}:${Date.now()}`,
      unitId: unit.unitId,
      brand: unit.brand,
      batchId: unit.batchId,
      type: "unit_transferred",
      data: { from: previousOwner, to: caller },
      ledger: Date.now(),
      txHash:
        sponsored?.sponsoredTxHash ??
        sha256(`xfer:${unit.unitId}:${caller}:${Date.now()}`).toString("hex"),
      finalized: true,
      createdAt: new Date().toISOString(),
    });

    return c.json({
      unitId: unit.unitId,
      from: previousOwner,
      to: caller,
      warrantyExpiry: unit.warrantyExpiry,
      ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Warranty Claims
  // ---------------------------------------------------------------------------

  router.get("/service-centers/:address/claims", requireAuth, async (c) => {
    const address = c.req.param("address");
    if (c.get("callerAccount") !== address) {
      return c.json({ error: "Forbidden" }, 403);
    }
    const claims = await deps.repo.listServiceCenterClaims(address);
    return c.json({ claims });
  });

  router.post("/claims", requireAuth, rateLimitWrite("claims"), async (c) => {
    const caller = c.get("callerAccount");
    const schema = z.object({
      unitId: z.string().length(64),
      serviceCenter: z.string().min(56),
      signedTxXdr: z.string().min(16).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid claim payload", details: parsed.error.flatten() }, 400);
    }

    const unit = await deps.repo.getUnit(parsed.data.unitId);
    if (!unit) {
      return c.json({ error: "UnitNotFound" }, 404);
    }
    if (unit.owner !== caller) {
      return c.json({ error: "NotAuthorized" }, 403);
    }
    const batch = await deps.repo.getBatch(unit.brand, unit.batchId);
    if (batch?.recalled || unit.status === "Recalled") {
      return c.json({ error: "BatchRecalled" }, 409);
    }
    if (unit.status !== "Active") {
      return c.json({ error: `Unit${unit.status}` }, 409);
    }

    const authorizedSc = await deps.repo.isServiceCenter(unit.brand, parsed.data.serviceCenter);
    if (!authorizedSc) {
      return c.json({ error: "ServiceCenterNotAuthorized" }, 403);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec > unit.warrantyExpiry) {
      return c.json({ error: "WarrantyExpired" }, 409);
    }
    if (unit.claimsUsed >= 5) {
      return c.json({ error: "ClaimLimitReached" }, 409);
    }

    const sponsored = await sponsorOptionalClientTx(
      parsed.data.signedTxXdr,
      caller,
      getCallerIp(c),
    );

    const claimId = unit.claimsUsed + 1;
    await deps.repo.upsertUnit({ ...unit, claimsUsed: claimId });
    await deps.repo.upsertClaim({
      unitId: unit.unitId,
      claimId,
      serviceCenter: parsed.data.serviceCenter,
      outcome: "Pending",
      reportHash: "0".repeat(64),
      filedAt: nowSec,
      resolvedAt: null,
    });
    await deps.repo.appendEvent({
      id: `claim:${unit.unitId}:${claimId}`,
      unitId: unit.unitId,
      brand: unit.brand,
      batchId: unit.batchId,
      type: "claim_filed",
      data: { claim_id: claimId, service_center: parsed.data.serviceCenter },
      ledger: Date.now(),
      txHash:
        sponsored?.sponsoredTxHash ??
        sha256(`claim:${unit.unitId}:${claimId}`).toString("hex"),
      finalized: true,
      createdAt: new Date().toISOString(),
    });

    return c.json(
      {
        unitId: unit.unitId,
        claimId,
        outcome: "Pending",
        ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
      },
      201,
    );
  });

  router.post("/claims/:id/resolve", requireAuth, rateLimitWrite("claims"), async (c) => {
    const caller = c.get("callerAccount");
    const claimId = Number(c.req.param("id"));
    if (!Number.isInteger(claimId) || claimId <= 0) {
      return c.json({ error: "Invalid claim ID" }, 400);
    }

    const schema = z.object({
      unitId: z.string().length(64),
      outcome: z.enum(["Approved", "Rejected", "Repaired", "Replaced"]),
      reportHash: z.string().length(64),
      signedTxXdr: z.string().min(16).optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid resolution payload", details: parsed.error.flatten() }, 400);
    }

    const unit = await deps.repo.getUnit(parsed.data.unitId);
    if (!unit) {
      return c.json({ error: "UnitNotFound" }, 404);
    }

    const claim = await deps.repo.getClaim(unit.unitId, claimId);
    if (!claim) {
      return c.json({ error: "ClaimNotFound" }, 404);
    }
    if (claim.outcome !== "Pending") {
      return c.json({ error: "ClaimAlreadyResolved" }, 409);
    }
    if (claim.serviceCenter !== caller) {
      return c.json({ error: "ServiceCenterNotAuthorized" }, 403);
    }

    const stillAuthorized = await deps.repo.isServiceCenter(unit.brand, caller);
    if (!stillAuthorized) {
      return c.json({ error: "ServiceCenterNotAuthorized" }, 403);
    }

    const sponsored = await sponsorOptionalClientTx(
      parsed.data.signedTxXdr,
      caller,
      getCallerIp(c),
    );

    const resolvedAt = Math.floor(Date.now() / 1000);
    await deps.repo.upsertClaim({
      ...claim,
      outcome: parsed.data.outcome,
      reportHash: parsed.data.reportHash,
      resolvedAt,
    });

    if (parsed.data.outcome === "Replaced") {
      await deps.repo.upsertUnit({ ...unit, status: "Retired" });
    }

    await deps.repo.appendEvent({
      id: `resolve:${unit.unitId}:${claimId}`,
      unitId: unit.unitId,
      brand: unit.brand,
      batchId: unit.batchId,
      type: "claim_resolved",
      data: {
        claim_id: claimId,
        outcome: parsed.data.outcome,
        report_hash: parsed.data.reportHash,
      },
      ledger: Date.now(),
      txHash:
        sponsored?.sponsoredTxHash ??
        sha256(`resolve:${unit.unitId}:${claimId}`).toString("hex"),
      finalized: true,
      createdAt: new Date().toISOString(),
    });

    return c.json({
      unitId: unit.unitId,
      claimId,
      outcome: parsed.data.outcome,
      reportHash: parsed.data.reportHash,
      resolvedAt,
      ...(sponsored ? { sponsoredTxHash: sponsored.sponsoredTxHash } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Off-chain Document Storage (Upload & Content-Addressed Download)
  // ---------------------------------------------------------------------------

  router.post("/files", requireAuth, rateLimitWrite("files"), async (c) => {
    const caller = c.get("callerAccount");
    const schema = z.object({
      contentBase64: z.string().min(1),
      mime: z.string().min(3).max(128),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid file upload payload", details: parsed.error.flatten() }, 400);
    }

    const bytes = Buffer.from(parsed.data.contentBase64, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) {
      return c.json({ error: "File size must be between 1B and 10MB" }, 413);
    }

    const stored = await deps.storage.put(bytes, parsed.data.mime);
    const meta = {
      hash: stored.hash,
      uploader: caller,
      mime: parsed.data.mime,
      size: stored.size,
      storageKey: stored.storageKey,
      createdAt: new Date().toISOString(),
    };
    await deps.repo.saveFileMetadata(meta);
    return c.json(meta, 201);
  });

  router.get("/files/:hash", async (c) => {
    const hash = c.req.param("hash");
    if (!/^[0-9a-fA-F]{64}$/.test(hash)) {
      return c.json({ error: "Invalid file hash" }, 400);
    }
    const meta = await deps.repo.getFileMetadata(hash.toLowerCase());
    if (!meta) {
      return c.json({ error: "FileNotFound" }, 404);
    }
    const content = await deps.storage.get(meta.storageKey);
    if (!content) {
      return c.json({ error: "FileBlobMissing" }, 404);
    }

    return new Response(Buffer.from(content), {
      status: 200,
      headers: {
        "Content-Type": meta.mime,
        "Content-Length": String(meta.size),
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `attachment; filename="${meta.hash}"`,
      },
    });
  });

  // ---------------------------------------------------------------------------
  // Fee-Bump Sponsorship, Soroban RPC Submission & TTL Maintenance
  // ---------------------------------------------------------------------------

  router.post("/sponsor", requireAuth, async (c) => {
    const caller = c.get("callerAccount");
    const ip = getCallerIp(c);
    if (
      !deps.rateLimiter.allow(`sponsor:${caller}`) ||
      !deps.rateLimiter.allow(`sponsor-ip:${ip}`)
    ) {
      return c.json({ error: "RateLimitExceeded" }, 429);
    }

    const schema = z.object({
      innerTxXdr: z.string().min(16),
      submit: z.boolean().optional(),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid transaction XDR", details: parsed.error.flatten() }, 400);
    }

    try {
      const sponsored = await deps.relayer.sponsorFeeBump({
        innerTxXdr: parsed.data.innerTxXdr,
        callerAccount: caller,
        callerIp: ip,
      });

      if (parsed.data.submit) {
        const submission = await deps.sorobanTx.submitSponsoredEnvelope(sponsored.feeBumpTxXdr);
        return c.json({ ...sponsored, submission });
      }
      return c.json(sponsored);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "SponsorshipFailed";
      const code = msg === "SponsorQuotaExceeded" ? 429 : 400;
      return c.json({ error: msg }, code);
    }
  });

  router.post(
    "/maintenance/ttl-sweep",
    requireAuth,
    requireAdmin,
    rateLimitWrite("maintenance"),
    async (c) => {
      const report = await deps.ttlWorker.runSweep();
      return c.json(report);
    },
  );

  // ---------------------------------------------------------------------------
  // NFC Signed-Counter Tags (NTAG 424 DNA SUN)
  // ---------------------------------------------------------------------------

  router.post("/brands/nfc/provision", requireAuth, rateLimitWrite("brand-write"), async (c) => {
    const caller = c.get("callerAccount");
    const brand = await deps.repo.getBrand(caller);
    if (!brand) {
      return c.json({ error: "BrandNotFound" }, 404);
    }
    if (!brand.verified) {
      return c.json({ error: "BrandNotVerified" }, 403);
    }

    const schema = z.object({
      tagUid: z.string().regex(/^[0-9a-fA-F]{14}$/, "7-byte hex UID required"),
      unitId: z.string().regex(/^[0-9a-fA-F]{64}$/, "32-byte hex unitId required"),
      aesKeyHex: z.string().regex(/^[0-9a-fA-F]{32}$/, "16-byte hex AES-128 key required"),
      initialCounter: z.number().int().min(0).max(0xffffff).default(0),
    });
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid NFC provision payload", details: parsed.error.flatten() }, 400);
    }

    const unit = await deps.repo.getUnit(parsed.data.unitId);
    if (unit && unit.brand !== caller) {
      return c.json({ error: "NotAuthorized" }, 403);
    }

    const tagUid = parsed.data.tagUid.toLowerCase();
    const encryptedAesKey = encryptSecret(
      parsed.data.aesKeyHex.toLowerCase(),
      deps.config.batchEncryptionKey,
    );
    const updatedAt = new Date().toISOString();
    await deps.repo.upsertNfcTag({
      tagUid,
      unitId: parsed.data.unitId,
      brand: caller,
      encryptedAesKey,
      lastCounter: parsed.data.initialCounter,
      updatedAt,
    });

    return c.json(
      {
        tagUid,
        unitId: parsed.data.unitId,
        brand: caller,
        lastCounter: parsed.data.initialCounter,
        updatedAt,
      },
      201,
    );
  });

  router.get("/verify/nfc", async (c) => {
    const piccDataHex = (c.req.query("picc_data") ?? "").trim().toLowerCase();
    const cmacHex = (c.req.query("cmac") ?? "").trim().toLowerCase();
    const uidParam = (c.req.query("uid") ?? "").trim().toLowerCase();

    if (!/^[0-9a-f]{32}$/.test(piccDataHex) || !/^[0-9a-f]{16}$/.test(cmacHex)) {
      return c.json({ error: "InvalidNfcParameters", authentic: false }, 400);
    }

    let matchedTag = uidParam ? await deps.repo.getNfcTag(uidParam) : null;
    let matchedAesKeyHex: string | null = null;

    if (matchedTag) {
      matchedAesKeyHex = decryptSecret(matchedTag.encryptedAesKey, deps.config.batchEncryptionKey);
    } else if (!uidParam) {
      const candidates = await deps.repo.listNfcTags();
      for (const candidate of candidates) {
        try {
          const aesKeyHex = decryptSecret(candidate.encryptedAesKey, deps.config.batchEncryptionKey);
          const check = verifyNtag424Sun({
            piccDataHex,
            cmacHex,
            aesKeyHex,
            lastCounter: -1,
          });
          if (check.uid === candidate.tagUid) {
            matchedTag = candidate;
            matchedAesKeyHex = aesKeyHex;
            break;
          }
        } catch {
          // Try next tag key
        }
      }
    }

    if (!matchedTag || !matchedAesKeyHex) {
      return c.json({ error: "NfcTagNotFound", authentic: false }, 404);
    }

    let result: ReturnType<typeof verifyNtag424Sun>;
    try {
      result = verifyNtag424Sun({
        piccDataHex,
        cmacHex,
        aesKeyHex: matchedAesKeyHex,
        lastCounter: matchedTag.lastCounter,
      });
    } catch {
      return c.json({ error: "InvalidNfcPayload", authentic: false }, 400);
    }

    if (!result.valid) {
      if (result.replayed) {
        return c.json(
          {
            error: "ClonedTagSuspected",
            status: "ClonedTagSuspected",
            authentic: false,
            tagUid: matchedTag.tagUid,
            counter: result.counter,
            lastCounter: matchedTag.lastCounter,
          },
          409,
        );
      }
      return c.json(
        {
          error: result.reason ?? "InvalidNfcSignature",
          status: "InvalidSignature",
          authentic: false,
          tagUid: matchedTag.tagUid,
        },
        400,
      );
    }

    const advance = await deps.repo.advanceNfcCounter(matchedTag.tagUid, result.counter);
    if (!advance.updated) {
      return c.json(
        {
          error: "ClonedTagSuspected",
          status: "ClonedTagSuspected",
          authentic: false,
          tagUid: matchedTag.tagUid,
          counter: result.counter,
          lastCounter: advance.previousCounter,
        },
        409,
      );
    }

    const [unit, brand] = await Promise.all([
      deps.repo.getUnit(matchedTag.unitId),
      deps.repo.getBrand(matchedTag.brand),
    ]);
    const batch = unit ? await deps.repo.getBatch(unit.brand, unit.batchId) : null;
    const nowSec = Math.floor(Date.now() / 1000);
    const unitState = unit ? computeUnitVerifyState(unit, batch, nowSec) : null;

    return c.json({
      authentic: unitState ? unitState.effectiveStatus !== "Flagged" : true,
      status: unitState ? unitState.verifyState : "Authentic",
      tagUid: matchedTag.tagUid,
      unitId: matchedTag.unitId,
      brand: {
        address: matchedTag.brand,
        domain: brand?.domain ?? null,
        verified: Boolean(brand?.verified),
      },
      counter: result.counter,
      ...(unitState && unit
        ? {
            unit: {
              status: unitState.effectiveStatus,
              warrantyValid: unitState.warrantyValid,
              warrantyExpiry: unit.warrantyExpiry,
            },
          }
        : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Marketplace Bulk Verification, Embeddable Badge & Partner API Keys
  // ---------------------------------------------------------------------------

  router.post(
    "/marketplace/api-keys",
    requireAuth,
    requireAdmin,
    rateLimitWrite("marketplace-admin"),
    async (c) => {
      const schema = z.object({
        id: z.string().min(3).max(128).optional(),
        partnerName: z.string().min(2).max(128),
        rateLimitPerMin: z.number().int().min(1).max(10_000).default(120),
        apiKey: z.string().min(16).max(256).optional(),
      });
      const parsed = schema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: "Invalid API key payload", details: parsed.error.flatten() }, 400);
      }

      const rawKey = parsed.data.apiKey ?? `vt_live_${randomBytes(24).toString("hex")}`;
      const id = parsed.data.id ?? randomUUID();
      const keyHash = sha256(rawKey).toString("hex");
      const createdAt = new Date().toISOString();

      await deps.repo.upsertApiKey({
        id,
        keyHash,
        partnerName: parsed.data.partnerName,
        rateLimitPerMin: parsed.data.rateLimitPerMin,
        active: true,
        createdAt,
      });

      return c.json(
        {
          id,
          partnerName: parsed.data.partnerName,
          rateLimitPerMin: parsed.data.rateLimitPerMin,
          apiKey: rawKey,
          createdAt,
        },
        201,
      );
    },
  );

  router.post(
    "/marketplace/verify-batch",
    optionalPartnerAuth("marketplace-batch"),
    async (c) => {
      const entrySchema = z.union([
        z.object({ unitId: z.string().length(64) }),
        z.object({
          brand: z.string().min(56),
          batchId: z.string().length(64),
          serial: z.string().min(1),
        }),
      ]);
      const schema = z.object({
        items: z.array(entrySchema).min(1).max(100),
      });
      const parsed = schema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: "Invalid verify-batch payload", details: parsed.error.flatten() }, 400);
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const results = await Promise.all(
        parsed.data.items.map(async (entry) => {
          let unitId: string;
          let serialHashHex: string | null = null;
          if ("unitId" in entry) {
            unitId = entry.unitId;
          } else {
            try {
              const batchIdBuf = hexToBytes32(entry.batchId);
              const serialHashBuf = computeSerialHash(entry.serial);
              serialHashHex = serialHashBuf.toString("hex");
              unitId = computeUnitId(entry.brand, batchIdBuf, serialHashBuf).toString("hex");
            } catch {
              return {
                unitId: null,
                status: "Invalid",
                authentic: false,
                brandVerified: false,
                recalled: false,
                warrantyValid: false,
                warrantyExpiry: null,
              };
            }
          }

          const unit = await deps.repo.getUnit(unitId);
          if (unit) {
            const [batch, brand] = await Promise.all([
              deps.repo.getBatch(unit.brand, unit.batchId),
              deps.repo.getBrand(unit.brand),
            ]);
            const { effectiveStatus, warrantyValid, verifyState } = computeUnitVerifyState(
              unit,
              batch,
              nowSec,
            );
            return {
              unitId,
              status: verifyState,
              authentic: effectiveStatus !== "Flagged",
              brandVerified: Boolean(brand?.verified),
              recalled: Boolean(batch?.recalled || effectiveStatus === "Recalled"),
              warrantyValid,
              warrantyExpiry: unit.warrantyExpiry,
            };
          }

          if (!("unitId" in entry) && serialHashHex) {
            const [batch, brand, provision] = await Promise.all([
              deps.repo.getBatch(entry.brand, entry.batchId),
              deps.repo.getBrand(entry.brand),
              deps.repo.getBatchUnitBySerialHash(entry.brand, entry.batchId, serialHashHex),
            ]);
            if (batch && provision) {
              return {
                unitId,
                status: batch.recalled ? "Recalled" : "AuthenticInactive",
                authentic: true,
                brandVerified: Boolean(brand?.verified),
                recalled: batch.recalled,
                warrantyValid: false,
                warrantyExpiry: null,
              };
            }
          }

          return {
            unitId,
            status: "Unknown",
            authentic: false,
            brandVerified: false,
            recalled: false,
            warrantyValid: false,
            warrantyExpiry: null,
          };
        }),
      );

      return c.json({ count: results.length, results });
    },
  );

  router.get(
    "/marketplace/badge/:unitId",
    optionalPartnerAuth("marketplace-badge"),
    async (c) => {
      const unitId = c.req.param("unitId");
      const format = (c.req.query("format") ?? "json").toLowerCase();
      if (format !== "json" && format !== "svg") {
        return c.json({ error: "Invalid badge format; expected json or svg" }, 400);
      }

      const unit = await deps.repo.getUnit(unitId);
      if (!unit) {
        return c.json({ error: "UnitNotFound" }, 404);
      }

      const [batch, brand] = await Promise.all([
        deps.repo.getBatch(unit.brand, unit.batchId),
        deps.repo.getBrand(unit.brand),
      ]);
      const nowSec = Math.floor(Date.now() / 1000);
      const { effectiveStatus, warrantyValid, verifyState } = computeUnitVerifyState(
        unit,
        batch,
        nowSec,
      );

      const payload = {
        unitId,
        status: verifyState,
        authentic: effectiveStatus !== "Flagged",
        brandVerified: Boolean(brand?.verified),
        recalled: Boolean(batch?.recalled || effectiveStatus === "Recalled"),
        warrantyValid,
        warrantyExpiry: unit.warrantyExpiry,
      };
      const etag = `"${sha256(JSON.stringify({ ...payload, format })).toString("hex").slice(0, 32)}"`;
      const cacheControl = "public, max-age=60, stale-while-revalidate=300";

      c.header("Cache-Control", cacheControl);
      c.header("ETag", etag);

      if (c.req.header("if-none-match") === etag) {
        return c.body(null, 304);
      }

      if (format === "svg") {
        return c.text(renderMarketplaceBadgeSvg(unitId, verifyState), 200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": cacheControl,
          ETag: etag,
        });
      }

      return c.json(payload);
    },
  );

  return router;
}
