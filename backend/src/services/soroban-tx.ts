import {
  Account,
  Address,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { derivePasskeySalt, sha256 } from "@veritag/sdk";
import type { BackendConfig } from "../config.js";

export interface SubmittedTxResult {
  txHash: string;
  ledger: number;
  status: "SUCCESS" | "SIMULATED_OFFLINE";
  returnValue?: unknown;
}

export type SorobanRpcErrorCode =
  | "SIMULATION_FAILED"
  | "SEND_REJECTED"
  | "TX_FAILED"
  | "TX_TIMEOUT"
  | "RPC_UNAVAILABLE";

export class SorobanRpcError extends Error {
  readonly code: SorobanRpcErrorCode;
  readonly txHash?: string;

  constructor(
    code: SorobanRpcErrorCode,
    message: string,
    options?: { txHash?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SorobanRpcError";
    this.code = code;
    this.txHash = options?.txHash;
  }
}

export interface SorobanPollOptions {
  initialIntervalMs?: number;
  maxIntervalMs?: number;
  backoffFactor?: number;
  timeoutMs?: number;
}

export interface SorobanRpcRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface SorobanTxServiceOptions {
  poll?: SorobanPollOptions;
  retry?: SorobanRpcRetryOptions;
}

/**
 * Computes the exact Soroban deterministic contract address (`C...`) deployed by
 * `AccountFactoryContract` via `env.deployer().with_current_contract(salt)`.
 */
export function computeDeterministicPasskeyAddress(
  factoryContractId: string,
  credentialId: string | Uint8Array,
  networkPassphrase: string,
): { walletAddress: string; salt: Buffer } {
  const salt = derivePasskeySalt(credentialId);
  const networkId = sha256(networkPassphrase);
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId,
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(factoryContractId).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  const contractIdHash = sha256(preimage.toXDR());
  return {
    walletAddress: StrKey.encodeContract(contractIdHash),
    salt,
  };
}

export class SorobanTransactionService {
  private readonly config: BackendConfig;
  private readonly server: rpc.Server;
  private readonly liveRpcEnabled: boolean;
  private readonly adminKeypair: Keypair | null;
  private readonly sponsorKeypair: Keypair | null;
  private readonly pollOptions: Required<SorobanPollOptions>;
  private readonly retryOptions: Required<SorobanRpcRetryOptions>;
  private readonly signerQueues = new Map<string, Promise<void>>();

  constructor(
    config: BackendConfig,
    server?: rpc.Server,
    options: SorobanTxServiceOptions = {},
  ) {
    this.config = config;
    this.server = server ?? new rpc.Server(config.sorobanRpcUrl, { allowHttp: true });
    this.liveRpcEnabled = Boolean(server) || process.env.SOROBAN_LIVE_RPC === "true";
    this.adminKeypair =
      config.registryAdminSecret &&
      config.registryAdminSecret !== "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4" &&
      StrKey.isValidEd25519SecretSeed(config.registryAdminSecret)
        ? Keypair.fromSecret(config.registryAdminSecret)
        : null;
    this.sponsorKeypair =
      config.sponsorSecret &&
      config.sponsorSecret !== "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4" &&
      StrKey.isValidEd25519SecretSeed(config.sponsorSecret)
        ? Keypair.fromSecret(config.sponsorSecret)
        : null;
    this.pollOptions = {
      initialIntervalMs: options.poll?.initialIntervalMs ?? 500,
      maxIntervalMs: options.poll?.maxIntervalMs ?? 4_000,
      backoffFactor: options.poll?.backoffFactor ?? 1.5,
      timeoutMs: options.poll?.timeoutMs ?? 30_000,
    };
    this.retryOptions = {
      maxRetries: options.retry?.maxRetries ?? 3,
      baseDelayMs: options.retry?.baseDelayMs ?? 250,
      maxDelayMs: options.retry?.maxDelayMs ?? 4_000,
    };
  }

  private async withSignerLock<T>(publicKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.signerQueues.get(publicKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = prev.then(() => next);
    this.signerQueues.set(publicKey, queued);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.signerQueues.get(publicKey) === queued) {
        this.signerQueues.delete(publicKey);
      }
    }
  }

  private isTransientRpcError(err: unknown): boolean {
    if (err instanceof SorobanRpcError) {
      return false;
    }
    const maybeObj = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } } | null;
    const status = Number(maybeObj?.status ?? maybeObj?.statusCode ?? maybeObj?.response?.status);
    if (status === 429 || (status >= 500 && status < 600)) {
      return true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return /\b(429|500|502|503|504)\b/.test(msg) || /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed/i.test(msg);
  }

  private async withRpcRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
    const { maxRetries, baseDelayMs, maxDelayMs } = this.retryOptions;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof SorobanRpcError) {
          throw err;
        }
        lastErr = err;
        if (!this.isTransientRpcError(err) || attempt >= maxRetries) {
          break;
        }
        const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
        const jitter = Math.floor(Math.random() * Math.max(1, Math.round(expDelay * 0.5)));
        await new Promise((resolve) => setTimeout(resolve, expDelay + jitter));
      }
    }
    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new SorobanRpcError("RPC_UNAVAILABLE", `${label}:${msg}`, { cause: lastErr });
  }

  isLiveRpcEnabled(): boolean {
    return this.liveRpcEnabled;
  }

  /**
   * Probes Soroban RPC health when live RPC is enabled or explicitly requested.
   */
  async checkHealth(): Promise<{ ok: boolean; status: string }> {
    try {
      const res = await this.server.getHealth();
      return {
        ok: res.status === "healthy",
        status: res.status,
      };
    } catch (err) {
      return {
        ok: false,
        status: err instanceof Error ? err.message : "unreachable",
      };
    }
  }

  /**
   * Simulates a read-only Soroban contract method call against Soroban RPC.
   */
  async simulateRead<T = unknown>(
    contractId: string,
    method: string,
    args: xdr.ScVal[] = [],
  ): Promise<{ ok: boolean; result?: T; error?: string }> {
    try {
      const dummySource = new Account(
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        "0",
      );
      const contract = new Contract(contractId);
      const tx = new TransactionBuilder(dummySource, {
        fee: "100",
        networkPassphrase: this.config.networkPassphrase,
      })
        .addOperation(contract.call(method, ...args))
        .setTimeout(30)
        .build();

      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        return { ok: false, error: sim.error };
      }
      if (rpc.Api.isSimulationSuccess(sim) && sim.result?.retval) {
        return { ok: true, result: scValToNative(sim.result.retval) as T };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "SimulationFailed",
      };
    }
  }

  /**
   * Checks whether a simulated transaction requires a `RestoreFootprint` operation first,
   * and if so, builds, signs, and submits the restoration transaction using the sponsor account.
   */
  async ensureEntriesRestored(
    simResponse: rpc.Api.SimulateTransactionResponse,
    heldSignerKey?: string,
  ): Promise<boolean> {
    if (!rpc.Api.isSimulationRestore(simResponse)) {
      return false;
    }
    const signer = this.sponsorKeypair ?? this.adminKeypair;
    if (!signer) {
      return false;
    }
    const runRestore = async (): Promise<boolean> => {
      const account = await this.withRpcRetry(
        () => this.server.getAccount(signer.publicKey()),
        "getAccountForRestore",
      );
      const restoreTx = new TransactionBuilder(account, {
        fee: simResponse.restorePreamble.minResourceFee,
        networkPassphrase: this.config.networkPassphrase,
      })
        .setSorobanData(simResponse.restorePreamble.transactionData.build())
        .addOperation(Operation.restoreFootprint({}))
        .setTimeout(30)
        .build();

      restoreTx.sign(signer);
      const sendRes = await this.withRpcRetry(
        () => this.server.sendTransaction(restoreTx),
        "sendRestoreTransaction",
      );
      if (sendRes.status === "ERROR") {
        throw new SorobanRpcError(
          "SEND_REJECTED",
          `RestoreSendError:${sendRes.errorResult?.toXDR("base64") ?? "unknown"}`,
          { txHash: sendRes.hash },
        );
      }
      if (sendRes.status === "PENDING") {
        await this.pollTxStatus(sendRes.hash);
      }
      return true;
    };

    if (heldSignerKey === signer.publicKey()) {
      return runRestore();
    }
    return this.withSignerLock(signer.publicKey(), runRestore);
  }

  /**
   * Submits a signed transaction or FeeBumpTransaction XDR to Soroban RPC and awaits finality.
   */
  async submitSponsoredEnvelope(envelopeXdr: string): Promise<SubmittedTxResult> {
    const parsed = TransactionBuilder.fromXDR(envelopeXdr, this.config.networkPassphrase);
    if (!this.liveRpcEnabled) {
      return {
        txHash: sha256(envelopeXdr).toString("hex"),
        ledger: Math.floor(Date.now() / 1000),
        status: "SIMULATED_OFFLINE",
      };
    }
    const sendRes = await this.withRpcRetry(
      () => this.server.sendTransaction(parsed),
      "sendSponsoredTransaction",
    );
    if (sendRes.status === "ERROR") {
      throw new SorobanRpcError(
        "SEND_REJECTED",
        `SorobanSendError:${sendRes.errorResult?.toXDR("base64") ?? "unknown"}`,
        { txHash: sendRes.hash },
      );
    }
    return this.pollTxStatus(sendRes.hash);
  }

  /**
   * Signs and submits a privileged admin or permissionless maintenance invocation on-chain
   * (e.g. `verify_brand`, `bump_batch_ttl`, `bump_unit_ttl`, or `AccountFactory.deploy`).
   */
  async relayContractCall(params: {
    contractId: string;
    method: string;
    args: xdr.ScVal[];
    useAdminSigner?: boolean;
  }): Promise<SubmittedTxResult> {
    const signer = params.useAdminSigner
      ? (this.adminKeypair ?? this.sponsorKeypair)
      : (this.sponsorKeypair ?? this.adminKeypair);

    if (!this.liveRpcEnabled) {
      return {
        txHash: sha256(
          `${params.contractId}:${params.method}:${Date.now()}:${Math.random()}`,
        ).toString("hex"),
        ledger: Math.floor(Date.now() / 1000),
        status: "SIMULATED_OFFLINE",
      };
    }
    if (!signer) {
      throw new SorobanRpcError("RPC_UNAVAILABLE", "SignerNotConfigured");
    }

    return this.withSignerLock(signer.publicKey(), async () => {
      const contract = new Contract(params.contractId);
      const buildTx = (account: Account) =>
        new TransactionBuilder(account, {
          fee: "10000",
          networkPassphrase: this.config.networkPassphrase,
        })
          .addOperation(contract.call(params.method, ...params.args))
          .setTimeout(30)
          .build();

      let sourceAccount = await this.withRpcRetry(
        () => this.server.getAccount(signer.publicKey()),
        "getAccount",
      );
      let rawTx = buildTx(sourceAccount);
      let sim = await this.withRpcRetry(
        () => this.server.simulateTransaction(rawTx),
        "simulateTransaction",
      );

      if (rpc.Api.isSimulationRestore(sim)) {
        const restored = await this.ensureEntriesRestored(sim, signer.publicKey());
        if (restored) {
          sourceAccount = await this.withRpcRetry(
            () => this.server.getAccount(signer.publicKey()),
            "getAccountAfterRestore",
          );
          rawTx = buildTx(sourceAccount);
          sim = await this.withRpcRetry(
            () => this.server.simulateTransaction(rawTx),
            "resimulateTransaction",
          );
        }
      }
      if (rpc.Api.isSimulationError(sim)) {
        throw new SorobanRpcError("SIMULATION_FAILED", `SimulationError:${sim.error}`);
      }
      if (rpc.Api.isSimulationRestore(sim)) {
        throw new SorobanRpcError("SIMULATION_FAILED", "SimulationRestoreRequiredAfterRestore");
      }

      const assembled = rpc.assembleTransaction(rawTx, sim).build();
      assembled.sign(signer);
      const sendRes = await this.withRpcRetry(
        () => this.server.sendTransaction(assembled),
        "sendTransaction",
      );
      if (sendRes.status === "ERROR") {
        throw new SorobanRpcError(
          "SEND_REJECTED",
          `TransactionRejectedByRpc:${sendRes.errorResult?.toXDR("base64") ?? "unknown"}`,
          { txHash: sendRes.hash },
        );
      }
      return this.pollTxStatus(sendRes.hash);
    });
  }

  async pollTxStatus(txHash: string, options?: SorobanPollOptions): Promise<SubmittedTxResult> {
    const initialIntervalMs = options?.initialIntervalMs ?? this.pollOptions.initialIntervalMs;
    const maxIntervalMs = options?.maxIntervalMs ?? this.pollOptions.maxIntervalMs;
    const backoffFactor = options?.backoffFactor ?? this.pollOptions.backoffFactor;
    const timeoutMs = options?.timeoutMs ?? this.pollOptions.timeoutMs;

    const deadline = Date.now() + timeoutMs;
    let intervalMs = initialIntervalMs;

    while (true) {
      const res = await this.withRpcRetry(
        () => this.server.getTransaction(txHash),
        "getTransaction",
      );
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          txHash,
          ledger: res.ledger,
          status: "SUCCESS",
          returnValue: res.returnValue ? scValToNative(res.returnValue) : undefined,
        };
      }
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new SorobanRpcError("TX_FAILED", `SorobanTxFailed:${txHash}`, { txHash });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
      intervalMs = Math.min(maxIntervalMs, Math.round(intervalMs * backoffFactor));
    }
    throw new SorobanRpcError("TX_TIMEOUT", `SorobanTxTimeout:${txHash}`, { txHash });
  }
}
