import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const TEXT_VERSION_PREFIX = "v1";
const BINARY_MAGIC = Buffer.from([0x4c, 0x45, 0x4e, 0x43, 0x01]); // "LENC\x01"
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEY_DERIVATION_SALT = "lifeos-pulse-data-key-v1";
const MAX_DERIVED_CACHE = 32;

const derivedKeyCache = new Map<string, Buffer>();

export interface KeyRing {
  primary: Buffer;
  previous: Buffer[];
  source: "explicit" | "env" | "file";
  keyPath?: string;
}

export interface LoadKeyRingOptions {
  stateDir?: string;
  primaryKey?: string;
  previousKeys?: string | string[];
}

export function resolvePulseStateDir(override?: string): string {
  if (override && override.trim()) return override.trim();
  const envDir = process.env.LIFEOS_PULSE_STATE_DIR?.trim();
  if (envDir) return envDir;
  const home = process.env.HOME ?? homedir();
  return join(home, ".claude", "LIFEOS", "PULSE", "state");
}

export function resolveKeyPath(stateDir?: string): string {
  return join(resolvePulseStateDir(stateDir), ".data-key");
}

function parseKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Encryption key material must not be empty");
  }

  // 64 hex chars = 32 raw bytes
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }

  // Strict base64url (43 chars without padding or 44 with '=') -> 32 raw bytes
  if (/^[A-Za-z0-9_-]{43}=?$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64url");
    if (decoded.length === KEY_BYTES) {
      return decoded;
    }
  }

  // Strict standard base64 (44 chars with trailing '=') -> 32 raw bytes
  if (/^[A-Za-z0-9+/]{43}=$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === KEY_BYTES) {
      return decoded;
    }
  }

  // Arbitrary passphrase: derive deterministic 32-byte key via scryptSync
  const cached = derivedKeyCache.get(trimmed);
  if (cached) return cached;

  const derived = scryptSync(trimmed, KEY_DERIVATION_SALT, KEY_BYTES);
  if (derivedKeyCache.size >= MAX_DERIVED_CACHE) {
    const oldest = derivedKeyCache.keys().next().value;
    if (oldest !== undefined) derivedKeyCache.delete(oldest);
  }
  derivedKeyCache.set(trimmed, derived);
  return derived;
}

function parsePreviousKeys(input: string | string[] | undefined, primary: Buffer): Buffer[] {
  if (!input) return [];
  const items = Array.isArray(input)
    ? input
    : input.split(",");

  const seen: Buffer[] = [primary];
  const out: Buffer[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = parseKeyMaterial(trimmed);
    const alreadySeen = seen.some((existing) => existing.equals(key));
    if (!alreadySeen) {
      seen.push(key);
      out.push(key);
    }
  }
  return out;
}

function loadOrCreateLocalKeyFile(stateDir?: string): { key: Buffer; keyPath: string } {
  const dir = resolvePulseStateDir(stateDir);
  const keyPath = join(dir, ".data-key");

  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath, "utf-8").trim();
    if (!raw) {
      throw new Error(`Local encryption key file is empty: ${keyPath}`);
    }
    return { key: parseKeyMaterial(raw), keyPath };
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const freshBytes = randomBytes(KEY_BYTES);
  const encoded = freshBytes.toString("base64url");
  try {
    writeFileSync(keyPath, `${encoded}\n`, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    chmodSync(keyPath, 0o600);
    return { key: freshBytes, keyPath };
  } catch (err) {
    // Handle concurrent creation race safely
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && existsSync(keyPath)) {
      const raw = readFileSync(keyPath, "utf-8").trim();
      return { key: parseKeyMaterial(raw), keyPath };
    }
    throw err;
  }
}

export function loadKeyRing(opts?: LoadKeyRingOptions): KeyRing {
  let primary: Buffer;
  let source: KeyRing["source"];
  let keyPath: string | undefined;

  if (opts?.primaryKey && opts.primaryKey.trim()) {
    primary = parseKeyMaterial(opts.primaryKey);
    source = "explicit";
  } else if (process.env.LIFEOS_DATA_KEY && process.env.LIFEOS_DATA_KEY.trim()) {
    primary = parseKeyMaterial(process.env.LIFEOS_DATA_KEY);
    source = "env";
  } else {
    const loaded = loadOrCreateLocalKeyFile(opts?.stateDir);
    primary = loaded.key;
    keyPath = loaded.keyPath;
    source = "file";
  }

  const prevInput = opts?.previousKeys !== undefined
    ? opts.previousKeys
    : process.env.LIFEOS_DATA_PREVIOUS_KEYS;
  const previous = parsePreviousKeys(prevInput, primary);

  return { primary, previous, source, keyPath };
}

function encryptRaw(plain: Uint8Array, key: Buffer): { iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv, tag, ciphertext };
}

function decryptRawWithKey(iv: Buffer, tag: Buffer, ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function parseEncodedText(encoded: string): { iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  if (typeof encoded !== "string") {
    throw new Error("Encrypted text must be a string");
  }
  const parts = encoded.split(":");
  if (parts.length !== 4 || parts[0] !== TEXT_VERSION_PREFIX) {
    throw new Error("Invalid encrypted text format");
  }
  const iv = Buffer.from(parts[1]!, "base64url");
  const tag = Buffer.from(parts[2]!, "base64url");
  const ciphertext = Buffer.from(parts[3]!, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("Invalid encrypted text IV or authentication tag length");
  }
  return { iv, tag, ciphertext };
}

function parseEncodedBuffer(buf: Uint8Array | Buffer): { iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const minLen = BINARY_MAGIC.length + IV_BYTES + TAG_BYTES;
  if (raw.length < minLen) {
    throw new Error("Encrypted buffer is truncated");
  }
  if (!raw.subarray(0, BINARY_MAGIC.length).equals(BINARY_MAGIC)) {
    throw new Error("Invalid encrypted buffer header");
  }
  const ivStart = BINARY_MAGIC.length;
  const tagStart = ivStart + IV_BYTES;
  const ctStart = tagStart + TAG_BYTES;
  return {
    iv: raw.subarray(ivStart, tagStart),
    tag: raw.subarray(tagStart, ctStart),
    ciphertext: raw.subarray(ctStart),
  };
}

function decryptWithRing(
  iv: Buffer,
  tag: Buffer,
  ciphertext: Buffer,
  ring: KeyRing,
): { plaintext: Buffer; usedPreviousKey: boolean } {
  try {
    return {
      plaintext: decryptRawWithKey(iv, tag, ciphertext, ring.primary),
      usedPreviousKey: false,
    };
  } catch {
    // Try rotated previous keys
  }

  for (const prevKey of ring.previous) {
    try {
      return {
        plaintext: decryptRawWithKey(iv, tag, ciphertext, prevKey),
        usedPreviousKey: true,
      };
    } catch {
      // Continue trying remaining previous keys
    }
  }

  throw new Error("Failed to decrypt payload: authentication failed or unknown key");
}

export function encryptText(plain: string, ring?: KeyRing): string {
  const activeRing = ring ?? loadKeyRing();
  const { iv, tag, ciphertext } = encryptRaw(Buffer.from(plain, "utf-8"), activeRing.primary);
  return `${TEXT_VERSION_PREFIX}:${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

export function decryptText(encoded: string, ring?: KeyRing): string {
  const activeRing = ring ?? loadKeyRing();
  const { iv, tag, ciphertext } = parseEncodedText(encoded);
  const { plaintext } = decryptWithRing(iv, tag, ciphertext, activeRing);
  return plaintext.toString("utf-8");
}

export function encryptBuffer(buf: Uint8Array | Buffer, ring?: KeyRing): Buffer {
  const activeRing = ring ?? loadKeyRing();
  const { iv, tag, ciphertext } = encryptRaw(buf, activeRing.primary);
  return Buffer.concat([BINARY_MAGIC, iv, tag, ciphertext]);
}

export function decryptBuffer(buf: Uint8Array | Buffer, ring?: KeyRing): Buffer {
  const activeRing = ring ?? loadKeyRing();
  const { iv, tag, ciphertext } = parseEncodedBuffer(buf);
  const { plaintext } = decryptWithRing(iv, tag, ciphertext, activeRing);
  return plaintext;
}

export function needsReencrypt(ciphertext: string | Uint8Array | Buffer, ring?: KeyRing): boolean {
  const activeRing = ring ?? loadKeyRing();
  const parsed = typeof ciphertext === "string"
    ? parseEncodedText(ciphertext)
    : parseEncodedBuffer(ciphertext);
  const { usedPreviousKey } = decryptWithRing(parsed.iv, parsed.tag, parsed.ciphertext, activeRing);
  return usedPreviousKey;
}

export function sha256Hex(data: string | Uint8Array | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function timingSafeTokenMatch(candidate: string, expectedSha256Hex: string): boolean {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  if (typeof expectedSha256Hex !== "string") return false;
  const normalizedExpected = expectedSha256Hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) return false;

  const candidateDigest = createHash("sha256").update(candidate, "utf-8").digest();
  const expectedDigest = Buffer.from(normalizedExpected, "hex");
  if (candidateDigest.length !== expectedDigest.length) return false;
  return timingSafeEqual(candidateDigest, expectedDigest);
}
