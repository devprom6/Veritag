import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "@veritag/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContentAddressedMemoryStorage,
  LocalDiskObjectStorage,
  S3CompatibleObjectStorage,
} from "../src/services/storage.js";

describe("ObjectStorageAdapter implementations", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "veritag-storage-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ContentAddressedMemoryStorage stores, deduplicates, and retrieves blobs", async () => {
    const storage = new ContentAddressedMemoryStorage("mem-bucket");
    const payload = Buffer.from("veritag-memory-blob", "utf8");
    const expectedHash = sha256(payload).toString("hex");

    const stored = await storage.put(payload, "text/plain");
    expect(stored.hash).toBe(expectedHash);
    expect(stored.size).toBe(payload.byteLength);
    expect(stored.storageKey).toBe(`mem-bucket/${expectedHash.slice(0, 2)}/${expectedHash}`);

    const fetched = await storage.get(stored.storageKey);
    expect(fetched).not.toBeNull();
    expect(Buffer.from(fetched!).toString("utf8")).toBe("veritag-memory-blob");

    expect(await storage.get("mem-bucket/00/missing")).toBeNull();
  });

  it("LocalDiskObjectStorage persists blobs to disk and retrieves them", async () => {
    const dir = makeTempDir();
    const storage = new LocalDiskObjectStorage(dir, "disk-bucket");
    const payload = Buffer.from("veritag-disk-blob", "utf8");
    const expectedHash = sha256(payload).toString("hex");

    const stored = await storage.put(payload, "application/octet-stream");
    expect(stored.hash).toBe(expectedHash);

    const fetched = await storage.get(stored.storageKey);
    expect(fetched).not.toBeNull();
    expect(Buffer.from(fetched!).toString("utf8")).toBe("veritag-disk-blob");

    expect(await storage.get("disk-bucket/ff/nonexistent")).toBeNull();
  });

  it("S3CompatibleObjectStorage handles 200 OK on PUT and remote GET fallback", async () => {
    const dir = makeTempDir();
    const payload = Buffer.from("s3-200-payload", "utf8");
    const expectedHash = sha256(payload).toString("hex");
    const expectedKey = `s3-bucket/${expectedHash.slice(0, 2)}/${expectedHash}`;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "PUT") {
        expect(String(url)).toBe(`https://s3.example/${expectedKey}`);
        return new Response(null, { status: 200 });
      }
      return new Response(payload, { status: 200 });
    });

    const storage = new S3CompatibleObjectStorage({
      endpoint: "https://s3.example/",
      bucket: "s3-bucket",
      localFallbackDir: dir,
      fetchImpl: fetchMock,
    });

    const stored = await storage.put(payload, "text/plain");
    expect(stored.hash).toBe(expectedHash);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Local fallback was also populated on 200 PUT
    const localHit = await storage.get(expectedKey);
    expect(Buffer.from(localHit!).toString("utf8")).toBe("s3-200-payload");

    // Remote GET when key is not in local fallback
    const remoteDir = makeTempDir();
    const remoteStorage = new S3CompatibleObjectStorage({
      endpoint: "https://s3.example",
      bucket: "s3-bucket",
      localFallbackDir: remoteDir,
      fetchImpl: fetchMock,
    });
    const remoteHit = await remoteStorage.get(expectedKey);
    expect(Buffer.from(remoteHit!).toString("utf8")).toBe("s3-200-payload");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("S3CompatibleObjectStorage falls back to local disk on 500 and network failure", async () => {
    const dir500 = makeTempDir();
    const payload500 = Buffer.from("s3-500-payload", "utf8");
    const fetch500 = vi.fn<typeof fetch>(
      async () => new Response("Internal Server Error", { status: 500 }),
    );

    const s3With500 = new S3CompatibleObjectStorage({
      endpoint: "https://s3.example",
      bucket: "b500",
      localFallbackDir: dir500,
      fetchImpl: fetch500,
    });
    const stored500 = await s3With500.put(payload500, "text/plain");
    expect(Buffer.from((await s3With500.get(stored500.storageKey))!).toString("utf8")).toBe(
      "s3-500-payload",
    );
    expect(await s3With500.get("b500/00/missing-on-500")).toBeNull();

    // Network failure
    const dirNet = makeTempDir();
    const payloadNet = Buffer.from("s3-network-err", "utf8");
    const fetchNetErr = vi.fn<typeof fetch>(async () => {
      throw new Error("ECONNREFUSED");
    });

    const s3WithNetErr = new S3CompatibleObjectStorage({
      endpoint: "https://s3.example",
      bucket: "bnet",
      localFallbackDir: dirNet,
      fetchImpl: fetchNetErr,
    });
    const storedNet = await s3WithNetErr.put(payloadNet, "text/plain");
    expect(Buffer.from((await s3WithNetErr.get(storedNet.storageKey))!).toString("utf8")).toBe(
      "s3-network-err",
    );
    expect(await s3WithNetErr.get("bnet/00/missing-on-net-err")).toBeNull();
  });
});
