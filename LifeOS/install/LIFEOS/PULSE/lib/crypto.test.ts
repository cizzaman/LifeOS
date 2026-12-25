import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  decryptBuffer,
  decryptText,
  encryptBuffer,
  encryptText,
  loadKeyRing,
  needsReencrypt,
  sha256Hex,
  timingSafeTokenMatch,
} from "./crypto";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-crypto-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.LIFEOS_DATA_KEY;
  delete process.env.LIFEOS_DATA_PREVIOUS_KEYS;
  delete process.env.LIFEOS_PULSE_STATE_DIR;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("crypto (AES-256-GCM + key rotation)", () => {
  test("encryptText and decryptText round-trip strings including Norwegian characters and empty string", () => {
    const ring = loadKeyRing({
      primaryKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });

    const plain = "Blåbær, øl og ærlig tekst — sensitiv brukermerknad!";
    const enc1 = encryptText(plain, ring);
    const enc2 = encryptText(plain, ring);

    expect(enc1.startsWith("v1:")).toBe(true);
    expect(enc1.split(":").length).toBe(4);
    expect(enc1).not.toBe(enc2); // fresh random IV each call
    expect(decryptText(enc1, ring)).toBe(plain);
    expect(decryptText(enc2, ring)).toBe(plain);

    const encEmpty = encryptText("", ring);
    expect(decryptText(encEmpty, ring)).toBe("");
    expect(needsReencrypt(enc1, ring)).toBe(false);
  });

  test("encryptBuffer and decryptBuffer round-trip binary attachments with LENC\\x01 header", () => {
    const ring = loadKeyRing({ primaryKey: "passphrase-for-buffer-tests" });
    const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x42]);
    const encrypted = encryptBuffer(raw, ring);

    expect(encrypted.subarray(0, 5).equals(Buffer.from([0x4c, 0x45, 0x4e, 0x43, 0x01]))).toBe(true);
    expect(encrypted.length).toBe(5 + 12 + 16 + raw.length);

    const decrypted = decryptBuffer(encrypted, ring);
    expect(decrypted.equals(raw)).toBe(true);
    expect(needsReencrypt(encrypted, ring)).toBe(false);

    // Empty buffer also round-trips cleanly
    const encEmpty = encryptBuffer(new Uint8Array(0), ring);
    expect(decryptBuffer(encEmpty, ring).length).toBe(0);
  });

  test("auto-generates local .data-key with 0600 permissions under LIFEOS_PULSE_STATE_DIR", () => {
    const dir = makeTempStateDir();
    process.env.LIFEOS_PULSE_STATE_DIR = dir;

    const ring1 = loadKeyRing();
    expect(ring1.source).toBe("file");
    expect(ring1.keyPath).toBe(join(dir, ".data-key"));
    const mode = statSync(ring1.keyPath!).mode & 0o777;
    expect(mode).toBe(0o600);

    const ct = encryptText("persisted secret", ring1);

    // Second load reads the same key file
    const ring2 = loadKeyRing();
    expect(ring2.primary.equals(ring1.primary)).toBe(true);
    expect(decryptText(ct, ring2)).toBe("persisted secret");
  });

  test("supports key rotation via LIFEOS_DATA_PREVIOUS_KEYS and reports needsReencrypt", () => {
    const keyV1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const keyV2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const keyV3 = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

    process.env.LIFEOS_DATA_KEY = keyV1;
    const oldText = encryptText("legacy wish note");
    const oldBuf = encryptBuffer(Buffer.from("legacy attachment bytes"));

    // Rotate active key to keyV3, keeping keyV2 and keyV1 in LIFEOS_DATA_PREVIOUS_KEYS
    process.env.LIFEOS_DATA_KEY = keyV3;
    process.env.LIFEOS_DATA_PREVIOUS_KEYS = `${keyV2}, ${keyV1}`;

    const rotatedRing = loadKeyRing();
    expect(rotatedRing.source).toBe("env");
    expect(rotatedRing.previous.length).toBe(2);

    // Decryption succeeds for old data and flags needsReencrypt=true
    expect(decryptText(oldText, rotatedRing)).toBe("legacy wish note");
    expect(needsReencrypt(oldText, rotatedRing)).toBe(true);

    expect(decryptBuffer(oldBuf, rotatedRing).toString("utf-8")).toBe("legacy attachment bytes");
    expect(needsReencrypt(oldBuf, rotatedRing)).toBe(true);

    // Newly encrypted data uses active key and has needsReencrypt=false
    const freshText = encryptText("fresh wish note", rotatedRing);
    expect(decryptText(freshText, rotatedRing)).toBe("fresh wish note");
    expect(needsReencrypt(freshText, rotatedRing)).toBe(false);

    // Attempting to decrypt freshText with only keyV1 fails
    const oldOnlyRing = loadKeyRing({ primaryKey: keyV1, previousKeys: [] });
    expect(() => decryptText(freshText, oldOnlyRing)).toThrow();
  });

  test("rejects tampered auth-tag, tampered ciphertext, and invalid headers", () => {
    const ring = loadKeyRing({
      primaryKey: "1111111111111111111111111111111111111111111111111111111111111111",
    });

    const encoded = encryptText("integrity protected");
    const parts = encoded.split(":");
    const tagBuf = Buffer.from(parts[2]!, "base64url");
    tagBuf[0] ^= 0xff;
    const tamperedTag = `${parts[0]}:${parts[1]}:${tagBuf.toString("base64url")}:${parts[3]}`;
    expect(() => decryptText(tamperedTag, ring)).toThrow();

    const ctBuf = Buffer.from(parts[3]!, "base64url");
    ctBuf[0] ^= 0x01;
    const tamperedCt = `${parts[0]}:${parts[1]}:${parts[2]}:${ctBuf.toString("base64url")}`;
    expect(() => decryptText(tamperedCt, ring)).toThrow();

    expect(() => decryptText("v2:abc:def:ghi", ring)).toThrow();

    // Tampered binary attachment
    const encBuf = encryptBuffer(Buffer.from("binary data"), ring);
    const badTagBuf = Buffer.from(encBuf);
    badTagBuf[5 + 12] ^= 0x80; // flip first bit of auth tag
    expect(() => decryptBuffer(badTagBuf, ring)).toThrow();

    const badMagic = Buffer.from(encBuf);
    badMagic[0] = 0x00;
    expect(() => decryptBuffer(badMagic, ring)).toThrow();

    expect(() => decryptBuffer(Buffer.from("short"), ring)).toThrow();
  });

  test("sha256Hex and timingSafeTokenMatch validate bearer tokens safely", () => {
    const token = "lifeos-test-bearer-token-value";
    const digest = sha256Hex(token);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);

    expect(timingSafeTokenMatch(token, digest)).toBe(true);
    expect(timingSafeTokenMatch(token, digest.toUpperCase())).toBe(true);
    expect(timingSafeTokenMatch("wrong-token", digest)).toBe(false);
    expect(timingSafeTokenMatch("", digest)).toBe(false);
    expect(timingSafeTokenMatch(token, "not-a-valid-hex-digest")).toBe(false);
  });
});
