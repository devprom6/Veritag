import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

export interface DecryptedPiccData {
  tag: number;
  uid: string;
  counter: number;
}

export interface VerifyNtag424SunParams {
  piccDataHex: string;
  cmacHex: string;
  aesKeyHex: string;
  lastCounter: number;
  macInput?: Buffer;
}

export interface VerifyNtag424SunResult {
  valid: boolean;
  replayed: boolean;
  uid: string;
  counter: number;
  reason?: string;
}

function assertHexBytes(hex: string, expectedBytes: number, label: string): Buffer {
  const normalized = hex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(normalized) || normalized.length !== expectedBytes * 2) {
    throw new Error(`Invalid${label}`);
  }
  return Buffer.from(normalized, "hex");
}

function aes128EcbEncrypt(key: Buffer, block16: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block16), cipher.final()]);
}

function shiftLeft1(buf: Buffer): Buffer {
  const out = Buffer.alloc(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    const b = buf[i]!;
    out[i] = ((b << 1) | carry) & 0xff;
    carry = (b & 0x80) !== 0 ? 1 : 0;
  }
  if ((buf[0]! & 0x80) !== 0) {
    out[15] = out[15]! ^ 0x87;
  }
  return out;
}

function xor16(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) {
    out[i] = a[i]! ^ b[i]!;
  }
  return out;
}

/**
 * Computes RFC 4493 AES-128-CMAC over `message` using a 16-byte `key`.
 */
export function aesCmac(key: Buffer, message: Buffer): Buffer {
  if (key.length !== 16) {
    throw new Error("InvalidAesKeyLength");
  }
  const zero = Buffer.alloc(16, 0);
  const l = aes128EcbEncrypt(key, zero);
  const k1 = shiftLeft1(l);
  const k2 = shiftLeft1(k1);

  const n = message.length === 0 ? 1 : Math.ceil(message.length / 16);
  const complete = message.length > 0 && message.length % 16 === 0;

  let x = Buffer.alloc(16, 0);
  for (let i = 0; i < n - 1; i++) {
    const block = message.subarray(i * 16, (i + 1) * 16);
    x = aes128EcbEncrypt(key, xor16(x, block));
  }

  const lastStart = (n - 1) * 16;
  let lastBlock: Buffer;
  if (complete) {
    lastBlock = xor16(message.subarray(lastStart), k1);
  } else {
    const padded = Buffer.alloc(16, 0);
    const rem = message.subarray(lastStart);
    rem.copy(padded, 0);
    padded[rem.length] = 0x80;
    lastBlock = xor16(padded, k2);
  }

  return aes128EcbEncrypt(key, xor16(x, lastBlock));
}

/**
 * Truncates a 16-byte AES-128-CMAC to 8 bytes per NXP AN12196 (odd-indexed bytes).
 */
export function truncateNtagCmac(cmac16: Buffer): Buffer {
  if (cmac16.length !== 16) {
    throw new Error("InvalidCmacLength");
  }
  return Buffer.from([
    cmac16[1]!,
    cmac16[3]!,
    cmac16[5]!,
    cmac16[7]!,
    cmac16[9]!,
    cmac16[11]!,
    cmac16[13]!,
    cmac16[15]!,
  ]);
}

/**
 * Derives the NTAG 424 DNA SDM File Read MAC session key (`K_SesSDMFileReadMAC`)
 * using SV2 = `3C C3 00 01 00 80 || UID[0..6] || SDMReadCtr[0..2]`.
 */
export function deriveSdmSessionMacKey(key: Buffer, uid: Buffer, readCounter: number): Buffer {
  if (uid.length !== 7) {
    throw new Error("InvalidNtagUidLength");
  }
  const sv2 = Buffer.alloc(16);
  sv2[0] = 0x3c;
  sv2[1] = 0xc3;
  sv2[2] = 0x00;
  sv2[3] = 0x01;
  sv2[4] = 0x00;
  sv2[5] = 0x80;
  uid.copy(sv2, 6, 0, 7);
  sv2[13] = readCounter & 0xff;
  sv2[14] = (readCounter >>> 8) & 0xff;
  sv2[15] = (readCounter >>> 16) & 0xff;
  return aesCmac(key, sv2);
}

/**
 * Decrypts NTAG 424 DNA `PICCData` (16 bytes, AES-128-CBC with zero IV) and extracts
 * the 7-byte UID and 3-byte little-endian `SDMReadCtr`.
 */
export function decryptPiccData(piccDataHex: string, metaReadKey: Buffer): DecryptedPiccData {
  if (metaReadKey.length !== 16) {
    throw new Error("InvalidAesKeyLength");
  }
  const cipherBuf = assertHexBytes(piccDataHex, 16, "PiccData");
  const decipher = createDecipheriv("aes-128-cbc", metaReadKey, Buffer.alloc(16, 0));
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);

  const tag = plain[0]!;
  const hasUid = (tag & 0x80) !== 0;
  const hasCtr = (tag & 0x40) !== 0;
  const uidLen = tag & 0x0f;

  if (!hasUid || !hasCtr || uidLen !== 7) {
    throw new Error("UnsupportedPiccDataTag");
  }

  const uid = plain.subarray(1, 8).toString("hex");
  const counter = plain[8]! | (plain[9]! << 8) | (plain[10]! << 16);
  return { tag, uid, counter };
}

/**
 * Encrypts a 16-byte NTAG 424 DNA `PICCData` payload (for provisioning/testing).
 */
export function encryptPiccData(params: {
  uidHex: string;
  counter: number;
  aesKeyHex: string;
  padding?: Buffer;
}): string {
  const key = assertHexBytes(params.aesKeyHex, 16, "AesKey");
  const uid = assertHexBytes(params.uidHex, 7, "NtagUid");
  if (!Number.isInteger(params.counter) || params.counter < 0 || params.counter > 0xffffff) {
    throw new Error("InvalidSdmCounter");
  }

  const plain = Buffer.alloc(16, 0);
  plain[0] = 0xc7; // UID + SDMReadCtr mirrored, 7-byte UID
  uid.copy(plain, 1);
  plain[8] = params.counter & 0xff;
  plain[9] = (params.counter >>> 8) & 0xff;
  plain[10] = (params.counter >>> 16) & 0xff;
  const pad = params.padding ?? randomBytes(5);
  pad.copy(plain, 11, 0, Math.min(5, pad.length));

  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString("hex");
}

/**
 * Computes the 8-byte truncated NTAG 424 DNA SUN CMAC (16 lowercase hex chars).
 */
export function computeNtag424SunCmac(params: {
  uidHex: string;
  counter: number;
  aesKeyHex: string;
  macInput?: Buffer;
}): string {
  const key = assertHexBytes(params.aesKeyHex, 16, "AesKey");
  const uid = assertHexBytes(params.uidHex, 7, "NtagUid");
  const sessionKey = deriveSdmSessionMacKey(key, uid, params.counter);
  const fullMac = aesCmac(sessionKey, params.macInput ?? Buffer.alloc(0));
  return truncateNtagCmac(fullMac).toString("hex");
}

/**
 * Verifies an NTAG 424 DNA SUN message (`picc_data` + `cmac`) and enforces strict
 * monotonic counter progression (`counter > lastCounter`).
 */
export function verifyNtag424Sun(params: VerifyNtag424SunParams): VerifyNtag424SunResult {
  const key = assertHexBytes(params.aesKeyHex, 16, "AesKey");
  const providedCmac = assertHexBytes(params.cmacHex, 8, "NtagCmac");
  const decrypted = decryptPiccData(params.piccDataHex, key);

  const expectedCmacHex = computeNtag424SunCmac({
    uidHex: decrypted.uid,
    counter: decrypted.counter,
    aesKeyHex: params.aesKeyHex,
    macInput: params.macInput,
  });
  const expectedCmac = Buffer.from(expectedCmacHex, "hex");

  if (!timingSafeEqual(providedCmac, expectedCmac)) {
    return {
      valid: false,
      replayed: false,
      uid: decrypted.uid,
      counter: decrypted.counter,
      reason: "InvalidNfcSignature",
    };
  }

  if (decrypted.counter <= params.lastCounter) {
    return {
      valid: false,
      replayed: true,
      uid: decrypted.uid,
      counter: decrypted.counter,
      reason: "ClonedTagSuspected",
    };
  }

  return {
    valid: true,
    replayed: false,
    uid: decrypted.uid,
    counter: decrypted.counter,
  };
}
