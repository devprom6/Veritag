import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import {
  Account,
  Keypair,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { base64UrlEncode, sha256 } from "@veritag/sdk";
import type pg from "pg";

export interface AuthTokenPayload {
  sub: string;
  iat: number;
  exp: number;
}

export interface ChallengeRecord {
  nonce: string;
  account: string;
  challengeHashHex: string;
  message: string;
  expiresAt: number;
}

export interface Sep10ChallengeOptions {
  serverSecret?: string;
  networkPassphrase: string;
  homeDomain: string;
  webAuthDomain?: string;
  timeoutSeconds?: number;
}

export interface Sep10ChallengeResponse {
  transaction: string;
  network_passphrase: string;
}

export interface Sep10VerifyOptions {
  serverSecret?: string;
  networkPassphrase: string;
  homeDomain: string;
  webAuthDomain?: string;
  nowSeconds?: number;
}

export interface Sep10VerificationResult {
  account: string;
  homeDomain: string;
  webAuthDomain: string;
  nonce: string;
  transactionHash: string;
}

export interface ChallengeStore {
  set(record: ChallengeRecord): Promise<void>;
  get(nonce: string): Promise<ChallengeRecord | undefined>;
  consume(nonce: string): Promise<ChallengeRecord | undefined>;
  pruneExpired(nowSec?: number): Promise<number>;
}

export class InMemoryChallengeStore implements ChallengeStore {
  private readonly challenges = new Map<string, ChallengeRecord>();
  private readonly maxChallenges: number;
  private readonly challengePruneIntervalMs: number;
  private lastChallengePruneMs = 0;

  constructor(options: { maxChallenges?: number; challengePruneIntervalMs?: number } = {}) {
    this.maxChallenges = options.maxChallenges ?? 10_000;
    this.challengePruneIntervalMs = options.challengePruneIntervalMs ?? 60_000;
  }

  async set(record: ChallengeRecord): Promise<void> {
    this.pruneIfNeeded();
    this.challenges.set(record.nonce, record);
  }

  async get(nonce: string): Promise<ChallengeRecord | undefined> {
    return this.challenges.get(nonce);
  }

  async consume(nonce: string): Promise<ChallengeRecord | undefined> {
    const existing = this.challenges.get(nonce);
    if (existing) {
      this.challenges.delete(nonce);
    }
    return existing;
  }

  async pruneExpired(nowSec = Math.floor(Date.now() / 1000)): Promise<number> {
    let removed = 0;
    for (const [nonce, challenge] of this.challenges) {
      if (challenge.expiresAt < nowSec) {
        this.challenges.delete(nonce);
        removed++;
      }
    }
    return removed;
  }

  private pruneIfNeeded(nowMs = Date.now()): void {
    if (
      this.challenges.size < this.maxChallenges &&
      nowMs - this.lastChallengePruneMs < this.challengePruneIntervalMs
    ) {
      return;
    }
    this.lastChallengePruneMs = nowMs;
    const nowSec = Math.floor(nowMs / 1000);
    for (const [nonce, challenge] of this.challenges) {
      if (challenge.expiresAt < nowSec) {
        this.challenges.delete(nonce);
      }
    }
    while (this.challenges.size >= this.maxChallenges) {
      const oldest = this.challenges.keys().next();
      if (oldest.done) {
        break;
      }
      this.challenges.delete(oldest.value);
    }
  }
}

export class PostgresChallengeStore implements ChallengeStore {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async set(record: ChallengeRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO auth_challenges (nonce, account, message, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (nonce) DO UPDATE
       SET account = EXCLUDED.account, message = EXCLUDED.message, expires_at = EXCLUDED.expires_at`,
      [record.nonce, record.account, record.message, record.expiresAt],
    );
  }

  async get(nonce: string): Promise<ChallengeRecord | undefined> {
    const res = await this.pool.query(
      `SELECT nonce, account, message, expires_at FROM auth_challenges WHERE nonce = $1`,
      [nonce],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    const message = String(row.message);
    return {
      nonce: String(row.nonce),
      account: String(row.account),
      challengeHashHex: sha256(message).toString("hex"),
      message,
      expiresAt: Number(row.expires_at),
    };
  }

  async consume(nonce: string): Promise<ChallengeRecord | undefined> {
    const res = await this.pool.query(
      `DELETE FROM auth_challenges WHERE nonce = $1
       RETURNING nonce, account, message, expires_at`,
      [nonce],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    const message = String(row.message);
    return {
      nonce: String(row.nonce),
      account: String(row.account),
      challengeHashHex: sha256(message).toString("hex"),
      message,
      expiresAt: Number(row.expires_at),
    };
  }

  async pruneExpired(nowSec = Math.floor(Date.now() / 1000)): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM auth_challenges WHERE expires_at < $1`,
      [nowSec],
    );
    return res.rowCount ?? 0;
  }
}

export interface AuthServiceOptions {
  appBaseUrl?: string;
  rpId?: string;
  allowRawP256Fallback?: boolean;
  challengeStore?: ChallengeStore;
  maxChallenges?: number;
  challengePruneIntervalMs?: number;
}

export interface PasskeyAssertionInput {
  publicKeyHex: string;
  authenticatorDataHex?: string;
  clientDataJsonBase64?: string;
}

const P256_SPKI_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
  "hex",
);

const ZERO_SECRET_PLACEHOLDER = "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

function decodeHex(input: string, errorCode: string): Buffer {
  if (input.length === 0 || input.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(input)) {
    throw new Error(errorCode);
  }
  return Buffer.from(input, "hex");
}

function decodeBase64(input: string, errorCode: string): Buffer {
  const trimmed = input.trim();
  if (trimmed.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new Error(errorCode);
  }
  return Buffer.from(trimmed, "base64");
}

export class AuthService {
  private readonly challengeStore: ChallengeStore;
  private readonly secret: string;
  private readonly options: AuthServiceOptions;

  constructor(jwtSecret: string, options: AuthServiceOptions = {}) {
    this.secret = jwtSecret;
    this.options = options;
    this.challengeStore =
      options.challengeStore ??
      new InMemoryChallengeStore({
        maxChallenges: options.maxChallenges,
        challengePruneIntervalMs: options.challengePruneIntervalMs,
      });
  }

  private resolveSep10ServerKeypair(serverSecret?: string): Keypair {
    if (
      serverSecret &&
      serverSecret !== ZERO_SECRET_PLACEHOLDER &&
      StrKey.isValidEd25519SecretSeed(serverSecret)
    ) {
      return Keypair.fromSecret(serverSecret);
    }
    return Keypair.fromRawEd25519Seed(sha256(`veritag-sep10:${this.secret}`));
  }

  private hasValidSignature(tx: Transaction, keypair: Keypair): boolean {
    const txHash = tx.hash();
    const expectedHint = Buffer.from(keypair.signatureHint());
    for (const decorated of tx.signatures) {
      const hint = Buffer.from(decorated.hint.toBytes());
      if (hint.length !== expectedHint.length || !hint.equals(expectedHint)) {
        continue;
      }
      if (keypair.verify(txHash, Buffer.from(decorated.signature.toBytes()))) {
        return true;
      }
    }
    return false;
  }

  private getExpectedOrigin(): string {
    if (!this.options.appBaseUrl) {
      throw new Error("WebAuthnOriginNotConfigured");
    }
    let url: URL;
    try {
      url = new URL(this.options.appBaseUrl);
    } catch {
      throw new Error("WebAuthnOriginNotConfigured");
    }
    if (!url.origin || url.origin === "null") {
      throw new Error("WebAuthnOriginNotConfigured");
    }
    return url.origin;
  }

  private getExpectedRpId(): string {
    if (this.options.rpId) {
      return this.options.rpId;
    }
    if (!this.options.appBaseUrl) {
      throw new Error("WebAuthnRpIdNotConfigured");
    }
    try {
      const url = new URL(this.options.appBaseUrl);
      if (url.hostname) {
        return url.hostname;
      }
    } catch {
      // Fall through to the configuration error below.
    }
    throw new Error("WebAuthnRpIdNotConfigured");
  }

  private validateWebAuthnAssertion(
    authenticatorData: Buffer,
    clientDataJsonBytes: Buffer,
    expectedChallengeB64: string,
  ): void {
    if (authenticatorData.length < 37) {
      throw new Error("InvalidAuthenticatorData");
    }

    const rpIdHash = authenticatorData.subarray(0, 32);
    const expectedRpIdHash = sha256(Buffer.from(this.getExpectedRpId(), "utf8"));
    if (!timingSafeEqual(rpIdHash, expectedRpIdHash)) {
      throw new Error("InvalidRpIdHash");
    }

    const flags = authenticatorData[32];
    if (flags === undefined || (flags & 0x01) === 0) {
      throw new Error("UserNotPresent");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(clientDataJsonBytes.toString("utf8"));
    } catch {
      throw new Error("InvalidClientDataJson");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("InvalidClientDataJson");
    }

    const clientData = parsed as Record<string, unknown>;
    if (clientData.type !== "webauthn.get") {
      throw new Error("InvalidWebAuthnType");
    }
    if (clientData.challenge !== expectedChallengeB64) {
      throw new Error("ChallengeMismatch");
    }
    if (typeof clientData.origin !== "string" || clientData.origin !== this.getExpectedOrigin()) {
      throw new Error("InvalidOrigin");
    }
  }

  /**
   * Builds and signs a SEP-10 challenge transaction XDR (sequence 0, manageData auth nonce
   * and web_auth_domain operations) for a Stellar `G...` Ed25519 account.
   */
  createSep10Challenge(account: string, options: Sep10ChallengeOptions): Sep10ChallengeResponse {
    if (!StrKey.isValidEd25519PublicKey(account)) {
      throw new Error("Invalid Stellar Ed25519 account address");
    }

    const serverKeypair = this.resolveSep10ServerKeypair(options.serverSecret);

    const timeoutSeconds = options.timeoutSeconds ?? 300;
    const nowSec = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(48).toString("base64");
    const homeDomain = options.homeDomain.trim() || "veritag.local";
    const webAuthDomain = (options.webAuthDomain ?? homeDomain).trim();

    // Per SEP-10: sequence number is 0 (TransactionBuilder increments "-1" to "0").
    const serverAccount = new Account(serverKeypair.publicKey(), "-1");
    const tx = new TransactionBuilder(serverAccount, {
      fee: "100",
      networkPassphrase: options.networkPassphrase,
      timebounds: {
        minTime: nowSec,
        maxTime: nowSec + timeoutSeconds,
      },
    })
      .addOperation(
        Operation.manageData({
          source: account,
          name: `${homeDomain} auth`,
          value: nonce,
        }),
      )
      .addOperation(
        Operation.manageData({
          source: serverKeypair.publicKey(),
          name: "web_auth_domain",
          value: webAuthDomain,
        }),
      )
      .build();

    tx.sign(serverKeypair);

    return {
      transaction: tx.toXDR(),
      network_passphrase: options.networkPassphrase,
    };
  }

  /**
   * Verifies a signed SEP-10 challenge transaction: server signature, sequence 0, valid
   * timebounds, client auth manageData operation, web_auth_domain operation, and client signature.
   */
  verifySep10Challenge(
    signedTxXdr: string,
    options: Sep10VerifyOptions,
  ): Sep10VerificationResult {
    if (typeof signedTxXdr !== "string" || signedTxXdr.length === 0) {
      throw new Error("InvalidSep10Transaction");
    }

    const homeDomain = options.homeDomain.trim();
    if (!homeDomain) {
      throw new Error("InvalidSep10HomeDomain");
    }
    const webAuthDomain = (options.webAuthDomain ?? homeDomain).trim();
    if (!webAuthDomain) {
      throw new Error("InvalidSep10WebAuthDomain");
    }

    let tx: Transaction;
    try {
      const parsed = TransactionBuilder.fromXdr(signedTxXdr, options.networkPassphrase);
      if (!(parsed instanceof Transaction)) {
        throw new Error("InvalidSep10Transaction");
      }
      tx = parsed;
    } catch {
      throw new Error("InvalidSep10Transaction");
    }

    const serverKeypair = this.resolveSep10ServerKeypair(options.serverSecret);
    if (tx.source !== serverKeypair.publicKey()) {
      throw new Error("InvalidSep10ServerAccount");
    }
    if (!this.hasValidSignature(tx, serverKeypair)) {
      throw new Error("InvalidSep10ServerSignature");
    }
    if (tx.sequence !== "0") {
      throw new Error("InvalidSep10Sequence");
    }

    const timeBounds = tx.timeBounds;
    if (!timeBounds) {
      throw new Error("InvalidSep10TimeBounds");
    }
    const minTime = Number(timeBounds.minTime);
    const maxTime = Number(timeBounds.maxTime);
    const nowSec = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (
      !Number.isSafeInteger(minTime) ||
      !Number.isSafeInteger(maxTime) ||
      maxTime <= minTime ||
      nowSec < minTime ||
      nowSec > maxTime
    ) {
      throw new Error("InvalidSep10TimeBounds");
    }

    let account: string | undefined;
    let nonce: string | undefined;
    let webAuthDomainSource: string | undefined;
    let webAuthDomainValue: string | undefined;
    let authOpCount = 0;
    let webAuthDomainCount = 0;
    const operations = tx.operations;
    if (operations.length < 2) {
      throw new Error("InvalidSep10Operations");
    }

    for (const op of operations) {
      if (op.type !== "manageData") {
        throw new Error("InvalidSep10Operations");
      }
      const effectiveSource = op.source ?? tx.source;
      if (op.name === `${homeDomain} auth`) {
        authOpCount += 1;
        if (authOpCount > 1 || !op.value || op.value.length === 0) {
          throw new Error("InvalidSep10Operations");
        }
        if (!StrKey.isValidEd25519PublicKey(effectiveSource) || effectiveSource === tx.source) {
          throw new Error("InvalidSep10Account");
        }
        account = effectiveSource;
        nonce = Buffer.from(op.value).toString("utf8");
      } else if (op.name === "web_auth_domain") {
        webAuthDomainCount += 1;
        if (webAuthDomainCount > 1) {
          throw new Error("InvalidSep10Operations");
        }
        webAuthDomainSource = effectiveSource;
        webAuthDomainValue = op.value ? Buffer.from(op.value).toString("utf8") : "";
      } else {
        throw new Error("InvalidSep10Operations");
      }
    }

    if (authOpCount !== 1 || !account || !nonce) {
      throw new Error("MissingSep10AuthOperation");
    }
    if (webAuthDomainCount !== 1 || webAuthDomainSource !== serverKeypair.publicKey()) {
      throw new Error("InvalidSep10WebAuthDomain");
    }
    if (webAuthDomainValue !== webAuthDomain) {
      throw new Error("InvalidSep10WebAuthDomain");
    }

    const clientKeypair = Keypair.fromPublicKey(account);
    if (!this.hasValidSignature(tx, clientKeypair)) {
      throw new Error("InvalidSep10ClientSignature");
    }

    return {
      account,
      homeDomain,
      webAuthDomain,
      nonce,
      transactionHash: Buffer.from(tx.hash()).toString("hex"),
    };
  }

  /**
   * Issues a SEP-10 style challenge message bound to `account` (either a Stellar G... Ed25519
   * public key or a Soroban C... passkey smart contract address) and a short-lived nonce.
   */
  async createChallenge(account: string, ttlSeconds = 300): Promise<ChallengeRecord> {
    if (!StrKey.isValidEd25519PublicKey(account) && !StrKey.isValidContract(account)) {
      throw new Error("Invalid Stellar account or Soroban contract address");
    }
    const nonce = randomBytes(24).toString("hex");
    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
    const message = `Veritag Authentication\nAccount: ${account}\nNonce: ${nonce}\nExpires: ${expiresAt}`;
    const challengeHashHex = sha256(message).toString("hex");

    const record: ChallengeRecord = {
      nonce,
      account,
      challengeHashHex,
      message,
      expiresAt,
    };
    await this.challengeStore.set(record);
    return record;
  }

  async peekChallenge(nonce: string): Promise<ChallengeRecord | undefined> {
    return this.challengeStore.get(nonce);
  }

  /**
   * Verifies an Ed25519 signature (for G... accounts) or a P-256 / WebAuthn signature
   * (for C... passkey smart contract accounts), burns the challenge nonce, and returns a JWT.
   */
  async verifyChallenge(
    nonce: string,
    signatureInput: string,
    tokenTtlSeconds = 3600,
    passkeyAssertion?: PasskeyAssertionInput,
  ): Promise<string> {
    const challenge = await this.challengeStore.consume(nonce);
    if (!challenge) {
      throw new Error("ChallengeNotFound");
    }

    const now = Math.floor(Date.now() / 1000);
    if (now > challenge.expiresAt) {
      throw new Error("ChallengeExpired");
    }

    const sigBytes = /^[0-9a-fA-F]{128}$/.test(signatureInput)
      ? Buffer.from(signatureInput, "hex")
      : Buffer.from(signatureInput, "base64");
    if (sigBytes.length !== 64) {
      throw new Error("InvalidSignature");
    }

    if (StrKey.isValidEd25519PublicKey(challenge.account)) {
      const kp = Keypair.fromPublicKey(challenge.account);
      const valid = kp.verify(Buffer.from(challenge.message, "utf8"), sigBytes);
      if (!valid) {
        throw new Error("InvalidSignature");
      }
      return this.signToken(challenge.account, tokenTtlSeconds);
    }

    // Soroban C... Passkey Smart Account verification via secp256r1
    if (!passkeyAssertion?.publicKeyHex) {
      throw new Error("MissingPasskeyPublicKey");
    }
    if (!/^[0-9a-fA-F]{130}$/.test(passkeyAssertion.publicKeyHex)) {
      throw new Error("InvalidPasskeyPublicKey");
    }
    const pubKeyBuf = Buffer.from(passkeyAssertion.publicKeyHex, "hex");
    if (pubKeyBuf.length !== 65 || pubKeyBuf[0] !== 0x04) {
      throw new Error("InvalidPasskeyPublicKey");
    }

    const spkiDer = Buffer.concat([P256_SPKI_PREFIX, pubKeyBuf]);
    const keyObject = createPublicKey({ key: spkiDer, format: "der", type: "spki" });

    const hasAuthenticatorData = passkeyAssertion.authenticatorDataHex !== undefined;
    const hasClientData = passkeyAssertion.clientDataJsonBase64 !== undefined;
    if (hasAuthenticatorData !== hasClientData) {
      throw new Error("IncompleteWebAuthnAssertion");
    }

    let signedPayload: Buffer;
    if (hasAuthenticatorData && hasClientData) {
      const authData = decodeHex(
        passkeyAssertion.authenticatorDataHex ?? "",
        "InvalidAuthenticatorData",
      );
      const clientDataJson = decodeBase64(
        passkeyAssertion.clientDataJsonBase64 ?? "",
        "InvalidClientDataJson",
      );
      const expectedChallengeB64 = base64UrlEncode(Buffer.from(challenge.challengeHashHex, "hex"));
      this.validateWebAuthnAssertion(authData, clientDataJson, expectedChallengeB64);
      const clientDataHash = sha256(clientDataJson);
      signedPayload = Buffer.concat([authData, clientDataHash]);
    } else if (this.options.allowRawP256Fallback) {
      signedPayload = Buffer.from(challenge.message, "utf8");
    } else {
      throw new Error("MissingWebAuthnAssertion");
    }

    const validP256 = verify(
      "sha256",
      signedPayload,
      { key: keyObject, dsaEncoding: "ieee-p1363" },
      sigBytes,
    );
    if (!validP256) {
      throw new Error("InvalidSignature");
    }

    return this.signToken(challenge.account, tokenTtlSeconds);
  }

  signToken(account: string, ttlSeconds = 3600): string {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payloadObj: AuthTokenPayload = {
      sub: account,
      iat: now,
      exp: now + ttlSeconds,
    };
    const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
    const signingInput = `${header}.${payload}`;
    const sig = createHmac("sha256", this.secret).update(signingInput).digest("base64url");
    return `${signingInput}.${sig}`;
  }

  verifyToken(token: string): AuthTokenPayload {
    if (typeof token !== "string") {
      throw new Error("MalformedToken");
    }
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new Error("MalformedToken");
    }
    const [headerPart, payloadPart, providedSig] = parts;
    const header = this.decodeJwtSegment(headerPart);
    if (
      !header ||
      typeof header !== "object" ||
      Array.isArray(header) ||
      (header as Record<string, unknown>).alg !== "HS256" ||
      (header as Record<string, unknown>).typ !== "JWT"
    ) {
      throw new Error("MalformedToken");
    }

    const signingInput = `${headerPart}.${payloadPart}`;
    const expectedSig = createHmac("sha256", this.secret).update(signingInput).digest();
    const actualSig = Buffer.from(providedSig, "base64url");

    if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
      throw new Error("InvalidTokenSignature");
    }

    const decoded = this.decodeJwtSegment(payloadPart);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new Error("MalformedToken");
    }
    const payload = decoded as Partial<AuthTokenPayload>;
    if (typeof payload.sub !== "string" || typeof payload.exp !== "number") {
      throw new Error("MalformedToken");
    }
    const now = Math.floor(Date.now() / 1000);
    if (now > payload.exp) {
      throw new Error("TokenExpired");
    }
    return payload as AuthTokenPayload;
  }

  private decodeJwtSegment(segment: string): unknown {
    try {
      const text = Buffer.from(segment, "base64url").toString("utf8");
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("MalformedToken");
    }
  }
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtSec: number;
}

export interface RateLimitStore {
  checkAndRecord(
    key: string,
    maxHits: number,
    windowMs: number,
    nowMs?: number,
  ): Promise<RateLimitDecision>;
  pruneExpired(cutoffMs: number): Promise<number>;
}

export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly hits = new Map<string, number[]>();

  async checkAndRecord(
    key: string,
    maxHits: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<RateLimitDecision> {
    const cutoff = nowMs - windowMs;
    const existing = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (existing.length >= maxHits) {
      this.hits.set(key, existing);
      const oldest = existing[0] ?? nowMs;
      return {
        allowed: false,
        limit: maxHits,
        remaining: 0,
        resetAtSec: Math.ceil((oldest + windowMs) / 1000),
      };
    }
    existing.push(nowMs);
    this.hits.set(key, existing);
    const oldest = existing[0] ?? nowMs;
    return {
      allowed: true,
      limit: maxHits,
      remaining: Math.max(0, maxHits - existing.length),
      resetAtSec: Math.ceil((oldest + windowMs) / 1000),
    };
  }

  async pruneExpired(cutoffMs: number): Promise<number> {
    let removed = 0;
    for (const [key, timestamps] of this.hits) {
      const kept = timestamps.filter((ts) => ts > cutoffMs);
      removed += timestamps.length - kept.length;
      if (kept.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, kept);
      }
    }
    return removed;
  }
}

export class PostgresRateLimitStore implements RateLimitStore {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async checkAndRecord(
    key: string,
    maxHits: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<RateLimitDecision> {
    const cutoff = nowMs - windowMs;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query(
        `SELECT hit_at FROM rate_limit_hits
         WHERE bucket_key = $1 AND hit_at > $2
         ORDER BY hit_at ASC`,
        [key, cutoff],
      );
      if (res.rows.length >= maxHits) {
        await client.query("COMMIT");
        const oldest = Number(res.rows[0]?.hit_at ?? nowMs);
        return {
          allowed: false,
          limit: maxHits,
          remaining: 0,
          resetAtSec: Math.ceil((oldest + windowMs) / 1000),
        };
      }
      await client.query(
        `INSERT INTO rate_limit_hits (bucket_key, hit_at) VALUES ($1, $2)`,
        [key, nowMs],
      );
      await client.query("COMMIT");
      const oldest = res.rows.length > 0 ? Number(res.rows[0]?.hit_at) : nowMs;
      return {
        allowed: true,
        limit: maxHits,
        remaining: Math.max(0, maxHits - (res.rows.length + 1)),
        resetAtSec: Math.ceil((oldest + windowMs) / 1000),
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async pruneExpired(cutoffMs: number): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM rate_limit_hits WHERE hit_at <= $1`,
      [cutoffMs],
    );
    return res.rowCount ?? 0;
  }
}

export class SlidingWindowRateLimiter {
  private readonly store: RateLimitStore;
  private readonly maxHits: number;
  private readonly windowMs: number;

  constructor(maxHitsPerWindow: number, windowMs = 60_000, store?: RateLimitStore) {
    this.maxHits = maxHitsPerWindow;
    this.windowMs = windowMs;
    this.store = store ?? new InMemoryRateLimitStore();
  }

  async check(key: string, nowMs = Date.now()): Promise<RateLimitDecision> {
    return this.store.checkAndRecord(key, this.maxHits, this.windowMs, nowMs);
  }

  async allow(key: string, nowMs = Date.now()): Promise<boolean> {
    return (await this.check(key, nowMs)).allowed;
  }
}
