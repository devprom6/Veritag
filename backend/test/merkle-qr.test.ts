import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  buildProductionBatch,
  decryptSecret,
  encryptSecret,
} from "../src/services/merkle.js";
import { formatPrintableExport, toCsvExport } from "../src/services/qr.js";

describe("merkle & qr services", () => {
  const encKey = "test-encryption-secret-32-bytes!";

  it("encrypts and decrypts secrets with AES-256-GCM and rejects auth-tag or ciphertext tampering", () => {
    const plain = "ABCD1234-EFGH5678-IJKL9012-MNOP3456";
    const encrypted = encryptSecret(plain, encKey);
    expect(decryptSecret(encrypted, encKey)).toBe(plain);

    const [ivHex, tagHex, dataHex] = encrypted.split(":");
    expect(ivHex).toBeTruthy();
    expect(tagHex).toBeTruthy();
    expect(dataHex).toBeTruthy();

    // Tamper auth tag
    const flippedTag = `${tagHex!.slice(0, -2)}${tagHex!.endsWith("00") ? "ff" : "00"}`;
    expect(() => decryptSecret(`${ivHex}:${flippedTag}:${dataHex}`, encKey)).toThrow();

    // Tamper ciphertext
    const flippedData = `${dataHex!.slice(0, -2)}${dataHex!.endsWith("00") ? "ff" : "00"}`;
    expect(() => decryptSecret(`${ivHex}:${tagHex}:${flippedData}`, encKey)).toThrow();

    // Wrong key
    expect(() => decryptSecret(encrypted, "wrong-key-secret")).toThrow();

    // Malformed payload
    expect(() => decryptSecret("only-one-part", encKey)).toThrow("MalformedEncryptedSecret");
  });

  it("builds production batches and rejects empty or duplicate serials", () => {
    const brand = Keypair.random().publicKey();

    expect(() =>
      buildProductionBatch({
        brand,
        batchCode: "EMPTY-1",
        warrantyMonths: 12,
        productMeta: "meta",
        count: 0,
        encryptionKeySecret: encKey,
      }),
    ).toThrow(/at least one unit/);

    expect(() =>
      buildProductionBatch({
        brand,
        batchCode: "DUP-1",
        warrantyMonths: 12,
        productMeta: "meta",
        serials: ["SN-1", "SN-1"],
        encryptionKeySecret: encKey,
      }),
    ).toThrow(/Duplicate serial/);

    const built = buildProductionBatch({
      brand,
      batchCode: "LOT-2026",
      warrantyMonths: 24,
      productMeta: { model: "Pro" },
      count: 3,
      encryptionKeySecret: encKey,
    });
    expect(built.batch.unitCount).toBe(3);
    expect(built.units).toHaveLength(3);
    expect(built.units[0]!.proof.length).toBeGreaterThan(0);
  });

  it("escapes CSV fields with quotes, commas, and newlines and throws when secrets are purged", () => {
    const brand = Keypair.random().publicKey();
    const built = buildProductionBatch({
      brand,
      batchCode: "CSV-LOT",
      warrantyMonths: 12,
      productMeta: "meta",
      serials: ['SN,"1"', "SN\n2"],
      encryptionKeySecret: encKey,
    });

    const printable = formatPrintableExport(built.units, "https://veritag.test", encKey, false);
    expect(printable).toHaveLength(2);
    expect(printable[0]!.qrSvg).toBeUndefined();

    const csv = toCsvExport(printable);
    const lines = csv.split("\n");
    expect(lines[0]).toBe("unit_id,serial,scratch_secret,qr_url,serial_hash");
    // Serial with comma and quotes must be RFC-4180 escaped
    expect(csv).toContain('"SN,""1"""');
    // Serial with newline must be quoted
    expect(csv).toContain('"SN\n2"');

    // Purged secrets throw SecretsAlreadyPurged
    const purgedUnits = built.units.map((u) => ({ ...u, encryptedSecret: null }));
    expect(() => formatPrintableExport(purgedUnits, "https://veritag.test", encKey, false)).toThrow(
      "SecretsAlreadyPurged",
    );
  });
});
