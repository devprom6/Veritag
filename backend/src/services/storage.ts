import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { sha256 } from "@veritag/sdk";

export interface StoredObjectResult {
  hash: string;
  storageKey: string;
  size: number;
}

export interface ObjectStorageAdapter {
  put(content: Uint8Array, mime: string): Promise<StoredObjectResult>;
  get(storageKey: string): Promise<Uint8Array | null>;
}

/**
 * Content-addressed in-memory storage adapter computing SHA-256 hashes compatible with
 * Soroban `BytesN<32>` report/receipt hashes.
 */
export class ContentAddressedMemoryStorage implements ObjectStorageAdapter {
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly bucket: string;

  constructor(bucket = "veritag-files") {
    this.bucket = bucket;
  }

  async put(content: Uint8Array, _mime: string): Promise<StoredObjectResult> {
    const hash = sha256(content).toString("hex");
    const storageKey = `${this.bucket}/${hash.slice(0, 2)}/${hash}`;
    if (!this.blobs.has(storageKey)) {
      this.blobs.set(storageKey, new Uint8Array(content));
    }
    return {
      hash,
      storageKey,
      size: content.byteLength,
    };
  }

  async get(storageKey: string): Promise<Uint8Array | null> {
    return this.blobs.get(storageKey) ?? null;
  }
}

/**
 * Content-addressed local disk storage adapter persisting files under `.data/storage/`.
 */
export class LocalDiskObjectStorage implements ObjectStorageAdapter {
  private readonly rootDir: string;
  private readonly bucket: string;

  constructor(rootDir = ".data/storage", bucket = "veritag-files") {
    this.rootDir = rootDir;
    this.bucket = bucket;
  }

  private resolvePath(storageKey: string): string {
    const resolvedRoot = resolve(this.rootDir);
    const resolvedTarget = resolve(resolvedRoot, storageKey);
    if (!resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) {
      throw new Error(`Invalid storage key path: ${storageKey}`);
    }
    return resolvedTarget;
  }

  async put(content: Uint8Array, _mime: string): Promise<StoredObjectResult> {
    const hash = sha256(content).toString("hex");
    const storageKey = `${this.bucket}/${hash.slice(0, 2)}/${hash}`;
    const fullPath = this.resolvePath(storageKey);
    if (!existsSync(fullPath)) {
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }
    return {
      hash,
      storageKey,
      size: content.byteLength,
    };
  }

  async get(storageKey: string): Promise<Uint8Array | null> {
    const fullPath = this.resolvePath(storageKey);
    if (!existsSync(fullPath)) return null;
    return new Uint8Array(readFileSync(fullPath));
  }
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/**
 * S3-compatible HTTP object storage adapter with AWS SigV4 signing and opt-in local disk fallback.
 */
export class S3CompatibleObjectStorage implements ObjectStorageAdapter {
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;
  private readonly enableLocalFallback: boolean;
  private readonly fallback: LocalDiskObjectStorage | null;
  private readonly fetchImpl: typeof fetch;

  constructor(params: {
    endpoint: string;
    bucket: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    region?: string;
    enableLocalFallback?: boolean;
    localFallbackDir?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.endpoint = params.endpoint.replace(/\/+$/, "");
    this.bucket = params.bucket;
    this.accessKeyId = params.accessKeyId ?? "";
    this.secretAccessKey = params.secretAccessKey ?? "";
    this.region = params.region ?? "us-east-1";
    this.enableLocalFallback = params.enableLocalFallback ?? false;
    this.fallback = this.enableLocalFallback
      ? new LocalDiskObjectStorage(params.localFallbackDir ?? ".data/storage", params.bucket)
      : null;
    this.fetchImpl = params.fetchImpl ?? fetch;
  }

  private buildSignedHeaders(
    method: "GET" | "PUT",
    targetUrl: string,
    payload: Uint8Array,
    extraHeaders: Record<string, string> = {},
  ): Record<string, string> {
    const headers: Record<string, string> = { ...extraHeaders };
    if (!this.accessKeyId || !this.secretAccessKey) {
      return headers;
    }

    const parsed = new URL(targetUrl);
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(payload);

    const signableHeaders: Record<string, string> = {
      host: parsed.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    for (const [k, v] of Object.entries(headers)) {
      signableHeaders[k.toLowerCase()] = v.trim();
    }

    const sortedKeys = Object.keys(signableHeaders).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${signableHeaders[k]}\n`).join("");
    const signedHeaders = sortedKeys.join(";");
    const canonicalRequest = [
      method,
      parsed.pathname,
      parsed.searchParams.toString(),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = hmacSha256(kSigning, stringToSign).toString("hex");

    return {
      ...headers,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  async put(content: Uint8Array, mime: string): Promise<StoredObjectResult> {
    const hash = sha256(content).toString("hex");
    const storageKey = `${this.bucket}/${hash.slice(0, 2)}/${hash}`;
    const targetUrl = `${this.endpoint}/${storageKey}`;
    try {
      const headers = this.buildSignedHeaders("PUT", targetUrl, content, {
        "Content-Type": mime,
      });
      const res = await this.fetchImpl(targetUrl, {
        method: "PUT",
        headers,
        body: Buffer.from(content),
      });
      if (res.ok) {
        return { hash, storageKey, size: content.byteLength };
      }
      if (!this.fallback) {
        throw new Error(`S3 PUT failed with status ${res.status}`);
      }
    } catch (err) {
      if (!this.fallback) {
        throw err;
      }
    }
    return this.fallback.put(content, mime);
  }

  async get(storageKey: string): Promise<Uint8Array | null> {
    const targetUrl = `${this.endpoint}/${storageKey}`;
    try {
      const headers = this.buildSignedHeaders("GET", targetUrl, new Uint8Array(0));
      const res = await this.fetchImpl(targetUrl, {
        method: "GET",
        headers,
      });
      if (res.ok) {
        return new Uint8Array(await res.arrayBuffer());
      }
    } catch {
      // Fall back to local disk when enabled
    }
    if (this.fallback) {
      return this.fallback.get(storageKey);
    }
    return null;
  }
}
