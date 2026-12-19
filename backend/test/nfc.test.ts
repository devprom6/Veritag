import { Keypair } from "@stellar/stellar-sdk";
import { computeSerialHash, computeUnitId, sha256 } from "@veritag/sdk";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import {
  aesCmac,
  computeNtag424SunCmac,
  decryptPiccData,
  deriveSdmSessionMacKey,
  encryptPiccData,
  truncateNtagCmac,
  verifyNtag424Sun,
} from "../src/services/nfc.js";

async function authenticateKeypair(
  app: ReturnType<typeof createApp>,
  kp: Keypair,
): Promise<string> {
  const chRes = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: kp.publicKey() }),
  });
  const challenge = (await chRes.json()) as { nonce: string; message: string };
  const signature = Buffer.from(kp.sign(Buffer.from(challenge.message, "utf8"))).toString("hex");
  const verRes = await app.request("/v1/auth/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: challenge.nonce, signature }),
  });
  const { token } = (await verRes.json()) as { token: string };
  return token;
}

describe("NTAG 424 DNA SUN (RFC 4493 AES-128-CMAC & NXP AN12196)", () => {
  // RFC 4493 Section 4 Test Vector 1 (empty message) & Test Vector 2 (16-byte message)
  const rfcKey = Buffer.from("2b7e151628aed2a6abf7158809cf4f3c", "hex");

  it("matches RFC 4493 AES-128-CMAC test vectors", () => {
    expect(aesCmac(rfcKey, Buffer.alloc(0)).toString("hex")).toBe(
      "bb1d6929e95937287fa37d129b756746",
    );
    expect(
      aesCmac(rfcKey, Buffer.from("6bc1bee22e409f96e93d7e117393172a", "hex")).toString("hex"),
    ).toBe("070a16b46b4d4144f79bdd9dd04a287c");
  });

  // NXP AN12196 NTAG 424 DNA SUN test vector:
  // Key = 00000000000000000000000000000000, UID = 0495816A5C5B80, SDMReadCtr = 3
  it("decrypts PICCData, derives SV2 session key, truncates CMAC, and detects replays", () => {
    const aesKeyHex = "00000000000000000000000000000000";
    const uidHex = "0495816a5c5b80";
    const counter = 3;

    const piccDataHex = encryptPiccData({
      uidHex,
      counter,
      aesKeyHex,
      padding: Buffer.from("0000000000", "hex"),
    });
    const decrypted = decryptPiccData(piccDataHex, Buffer.from(aesKeyHex, "hex"));
    expect(decrypted.uid).toBe(uidHex);
    expect(decrypted.counter).toBe(counter);

    const sessionKey = deriveSdmSessionMacKey(
      Buffer.from(aesKeyHex, "hex"),
      Buffer.from(uidHex, "hex"),
      counter,
    );
    const expectedTruncated = truncateNtagCmac(aesCmac(sessionKey, Buffer.alloc(0))).toString("hex");
    const cmacHex = computeNtag424SunCmac({ uidHex, counter, aesKeyHex });
    expect(cmacHex).toBe(expectedTruncated);

    const ok = verifyNtag424Sun({ piccDataHex, cmacHex, aesKeyHex, lastCounter: 2 });
    expect(ok.valid).toBe(true);
    expect(ok.replayed).toBe(false);
    expect(ok.counter).toBe(3);

    const replay = verifyNtag424Sun({ piccDataHex, cmacHex, aesKeyHex, lastCounter: 3 });
    expect(replay.valid).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.reason).toBe("ClonedTagSuspected");

    const badCmac = verifyNtag424Sun({
      piccDataHex,
      cmacHex: "ffffffffffffffff",
      aesKeyHex,
      lastCounter: 2,
    });
    expect(badCmac.valid).toBe(false);
    expect(badCmac.replayed).toBe(false);
    expect(badCmac.reason).toBe("InvalidNfcSignature");
  });

  it("provisions NFC tag and enforces monotonic counter via /v1/brands/nfc/provision and /v1/verify/nfc", async () => {
    const brandKp = Keypair.random();
    const otherBrandKp = Keypair.random();
    const ownerKp = Keypair.random();
    const repo = new InMemoryRepository();
    const config = {
      ...loadConfig({}),
      jwtSecret: "nfc-test-jwt-secret-key-32-bytes!",
      batchEncryptionKey: "nfc-test-enc-secret-key-32-bytes!",
    };
    const app = createApp({ config, repo });

    await repo.upsertBrand({
      address: brandKp.publicKey(),
      admin: brandKp.publicKey(),
      domain: "luxury-nfc.example",
      verified: true,
      createdAt: new Date().toISOString(),
    });
    await repo.upsertBrand({
      address: otherBrandKp.publicKey(),
      admin: otherBrandKp.publicKey(),
      domain: "other.example",
      verified: true,
      createdAt: new Date().toISOString(),
    });

    const batchIdBuf = sha256("NFC-LOT-1");
    const batchId = batchIdBuf.toString("hex");
    const serialHashBuf = computeSerialHash("SN-NFC-001");
    const unitId = computeUnitId(brandKp.publicKey(), batchIdBuf, serialHashBuf).toString("hex");

    await repo.upsertUnit({
      unitId,
      brand: brandKp.publicKey(),
      batchId,
      owner: ownerKp.publicKey(),
      status: "Active",
      activatedAt: Math.floor(Date.now() / 1000) - 60,
      warrantyExpiry: Math.floor(Date.now() / 1000) + 86_400,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    });

    const brandToken = await authenticateKeypair(app, brandKp);
    const otherToken = await authenticateKeypair(app, otherBrandKp);
    const tagUid = "04a1b2c3d4e5f6";
    const aesKeyHex = "00112233445566778899aabbccddeeff";

    // Other brand cannot provision a tag for brandKp's unit
    const forbiddenRes = await app.request("/v1/brands/nfc/provision", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${otherToken}`,
      },
      body: JSON.stringify({ tagUid, unitId, aesKeyHex }),
    });
    expect(forbiddenRes.status).toBe(403);

    // Brand provisions tag
    const provRes = await app.request("/v1/brands/nfc/provision", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${brandToken}`,
      },
      body: JSON.stringify({ tagUid, unitId, aesKeyHex, initialCounter: 0 }),
    });
    expect(provRes.status).toBe(201);

    // First tap with counter = 1 succeeds
    const picc1 = encryptPiccData({ uidHex: tagUid, counter: 1, aesKeyHex });
    const cmac1 = computeNtag424SunCmac({ uidHex: tagUid, counter: 1, aesKeyHex });
    const tap1Res = await app.request(`/v1/verify/nfc?picc_data=${picc1}&cmac=${cmac1}`);
    expect(tap1Res.status).toBe(200);
    const tap1Body = (await tap1Res.json()) as {
      authentic: boolean;
      counter: number;
      unitId: string;
    };
    expect(tap1Body.authentic).toBe(true);
    expect(tap1Body.counter).toBe(1);
    expect(tap1Body.unitId).toBe(unitId);

    // Replaying counter = 1 is rejected as ClonedTagSuspected (409)
    const replayRes = await app.request(`/v1/verify/nfc?picc_data=${picc1}&cmac=${cmac1}`);
    expect(replayRes.status).toBe(409);
    const replayBody = (await replayRes.json()) as { error: string; authentic: boolean };
    expect(replayBody.error).toBe("ClonedTagSuspected");
    expect(replayBody.authentic).toBe(false);

    // Next tap with counter = 2 succeeds
    const picc2 = encryptPiccData({ uidHex: tagUid, counter: 2, aesKeyHex });
    const cmac2 = computeNtag424SunCmac({ uidHex: tagUid, counter: 2, aesKeyHex });
    const tap2Res = await app.request(`/v1/verify/nfc?picc_data=${picc2}&cmac=${cmac2}`);
    expect(tap2Res.status).toBe(200);

    // Tampered CMAC is rejected (400)
    const picc3 = encryptPiccData({ uidHex: tagUid, counter: 3, aesKeyHex });
    const badRes = await app.request(`/v1/verify/nfc?picc_data=${picc3}&cmac=0000000000000000`);
    expect(badRes.status).toBe(400);
  });
});
