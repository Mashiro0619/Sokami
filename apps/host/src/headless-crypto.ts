// Fail-closed AES-256-GCM credential encryption for the headless Host daemon (`apps/host/src/headless.ts`).
// Never stores plaintext secrets; returns unavailable when no master key is configured.

import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";

const MAGIC = Buffer.from("SKM1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const SALT_BYTES = 32;
const MAX_KEY_FILE_BYTES = 64 * 1024;
const MIN_PASSPHRASE_LENGTH = 12;
const SCRYPT_N = 65_536;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const HEX_KEY_RE = /^(?:hex:)?([0-9a-fA-F]{64})$/;
const SALT_FILENAME = "headless-master.salt";
const LEGACY_SALT_FILENAME = ".master.salt";
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export interface HeadlessCredentialCrypto {
  readonly available: boolean;
  readonly source: "none" | "env" | "key-file";
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plaintext: string): Promise<Uint8Array>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  dispose(): void;
}

export interface HeadlessCryptoOptions {
  /** Absolute directory holding encrypted credentials. */
  readonly credentialsDir: string;
  /** Optional Sokami home directory where `headless-master.salt` is stored outside `credentials/` (F-P1-79). */
  readonly homeDir?: string;
  /** Value of `SOKAMI_MASTER_KEY` when provided. */
  readonly masterKeyEnv?: string;
  /** Explicit path to a master key file (`--key-file`). */
  readonly keyFile?: string;
  /** When `true` and `keyFile` does not exist yet, creates a CSPRNG 32-byte key file with owner-only permissions. */
  readonly initKeyFile?: boolean;
}

function resolveWindowsSystemBinary(exeName: string): string {
  const sysRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  return join(sysRoot, "System32", exeName);
}

function resolveWindowsPrincipalGrant(): string {
  try {
    const whoami = resolveWindowsSystemBinary("whoami.exe");
    const out = execFileSync(whoami, ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    const sidMatch = /"(S-1-[0-9-]+)"/.exec(out);
    if (sidMatch?.[1] !== undefined) {
      return `*${sidMatch[1]}:(F)`;
    }
  } catch {
    // Fall back to os.userInfo().username below.
  }
  return `${userInfo().username}:(F)`;
}

function tightenFileAcl(filePath: string, strict: boolean): void {
  if (process.platform !== "win32") return;
  try {
    const icacls = resolveWindowsSystemBinary("icacls.exe");
    const userGrant = resolveWindowsPrincipalGrant();
    execFileSync(icacls, [filePath, "/inheritance:r", "/grant:r", "*S-1-5-18:(F)", userGrant], {
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (error) {
    if (strict) {
      throw new Error(
        `Failed to lock down Windows ACL on ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function readRegularFileBounded(filePath: string, label: string, maxBytes: number, checkPosixMode = false): Buffer {
  const lstat = lstatSync(filePath);
  if (lstat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symbolic link: ${filePath}`);
  }
  if (!lstat.isFile()) {
    throw new Error(`${label} must be a regular file: ${filePath}`);
  }
  const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`${label} must be a regular file: ${filePath}`);
    }
    if (checkPosixMode && process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      throw new Error(`${label} permissions are too permissive (expected 0600 or stricter): ${filePath}`);
    }
    if (st.size > maxBytes) {
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes: ${filePath}`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const read = readSync(fd, buf, offset, st.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

function writeExclusiveHardened(filePath: string, payload: Buffer, strictAcl: boolean): void {
  const fd = openSync(filePath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
  let completed = false;
  try {
    // Apply restrictive Windows ACL BEFORE writing secret bytes into the newly created empty file.
    tightenFileAcl(filePath, strictAcl);
    let offset = 0;
    while (offset < payload.byteLength) {
      offset += writeSync(fd, payload, offset, payload.byteLength - offset);
    }
    completed = true;
  } finally {
    closeSync(fd);
    if (!completed) {
      try {
        unlinkSync(filePath);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

function readSaltOrThrow(saltPath: string): Buffer {
  const existing = readRegularFileBounded(saltPath, "master salt file", SALT_BYTES);
  if (existing.byteLength !== SALT_BYTES) {
    throw new Error(`Invalid master salt file length at ${saltPath} (expected ${SALT_BYTES} bytes)`);
  }
  return existing;
}

function resolveSaltDirectory(credentialsDir: string, homeDir?: string): string {
  if (homeDir !== undefined && homeDir.trim().length > 0) return homeDir;
  return basename(credentialsDir) === "credentials" ? dirname(credentialsDir) : credentialsDir;
}

function loadOrCreateSalt(credentialsDir: string, homeDir?: string): Buffer {
  const saltDir = resolveSaltDirectory(credentialsDir, homeDir);
  mkdirSync(saltDir, { recursive: true, mode: 0o700 });
  const primaryPath = join(saltDir, SALT_FILENAME);
  if (existsSync(primaryPath)) {
    return readSaltOrThrow(primaryPath);
  }
  // Backward-compatible read of legacy `<credentialsDir>/.master.salt` (F-P1-79).
  const legacyPath = join(credentialsDir, LEGACY_SALT_FILENAME);
  if (existsSync(legacyPath)) {
    return readSaltOrThrow(legacyPath);
  }
  const generated = randomBytes(SALT_BYTES);
  try {
    writeExclusiveHardened(primaryPath, generated, false);
    return generated;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }
  return readSaltOrThrow(primaryPath);
}

function parseKeyMaterial(raw: string, credentialsDir: string, homeDir?: string): Buffer {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Master key must not be empty");
  }
  // Fail closed when an explicit encoding prefix (`hex:` / `base64:`, case-insensitive) is malformed instead of falling through to scrypt.
  if (/^hex:/i.test(trimmed)) {
    const hexMatch = /^(?:hex:)([0-9a-fA-F]{64})$/i.exec(trimmed);
    if (hexMatch?.[1] === undefined) {
      throw new Error("hex: master key must contain exactly 64 hexadecimal characters (32 bytes)");
    }
    return Buffer.from(hexMatch[1], "hex");
  }
  if (/^base64:/i.test(trimmed)) {
    const b64Match = /^base64:([A-Za-z0-9+/=]{43,44})$/i.exec(trimmed);
    if (b64Match?.[1] === undefined) {
      throw new Error(`base64: master key must be valid base64 encoding exactly ${KEY_BYTES} bytes`);
    }
    const decoded = Buffer.from(b64Match[1], "base64");
    if (decoded.byteLength !== KEY_BYTES) {
      throw new Error(`base64: master key must decode to exactly ${KEY_BYTES} bytes (got ${decoded.byteLength})`);
    }
    return decoded;
  }
  const bareHex = HEX_KEY_RE.exec(trimmed);
  if (bareHex?.[1] !== undefined) {
    return Buffer.from(bareHex[1], "hex");
  }
  if (trimmed.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `Passphrase master key must be at least ${MIN_PASSPHRASE_LENGTH} characters (or provide a 64-char hex / base64: 32-byte key)`,
    );
  }
  const salt = loadOrCreateSalt(credentialsDir, homeDir);
  return scryptSync(trimmed, salt, KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
}

function readKeyFileText(keyFile: string): string {
  const raw = readRegularFileBounded(keyFile, "master key file", MAX_KEY_FILE_BYTES, true);
  try {
    return raw.toString("utf8");
  } finally {
    raw.fill(0);
  }
}

function loadOrInitKeyFile(keyFile: string, initKeyFile: boolean): string {
  try {
    return readKeyFileText(keyFile);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
  if (!initKeyFile) {
    throw new Error(`Master key file does not exist: ${keyFile} (pass --init-key-file to generate one)`);
  }
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  const generated = `hex:${randomBytes(KEY_BYTES).toString("hex")}\n`;
  const buf = Buffer.from(generated, "utf8");
  try {
    writeExclusiveHardened(keyFile, buf, true);
    return generated;
  } catch (error) {
    if (isErrno(error, "EEXIST")) {
      return readKeyFileText(keyFile);
    }
    throw error;
  } finally {
    buf.fill(0);
  }
}

/**
 * Builds the headless Host's AES-256-GCM credential cipher.
 * If neither `keyFile` nor `masterKeyEnv` is provided, encryption stays strictly disabled (fail closed).
 */
export function createHeadlessCredentialCrypto(options: HeadlessCryptoOptions): HeadlessCredentialCrypto {
  const hasKeyFile = options.keyFile !== undefined && options.keyFile.trim().length > 0;
  const hasEnv = options.masterKeyEnv !== undefined && options.masterKeyEnv.length > 0;

  if (!hasKeyFile && !hasEnv) {
    return {
      available: false,
      source: "none",
      async isAsyncEncryptionAvailable() {
        return false;
      },
      async encryptStringAsync() {
        throw new Error("Headless credential encryption is not configured (set SOKAMI_MASTER_KEY or --key-file)");
      },
      async decryptStringAsync() {
        throw new Error("Headless credential encryption is not configured (set SOKAMI_MASTER_KEY or --key-file)");
      },
      dispose() {},
    };
  }

  const rawMaterial = hasKeyFile
    ? loadOrInitKeyFile(options.keyFile as string, options.initKeyFile === true)
    : (options.masterKeyEnv as string);
  const key = parseKeyMaterial(rawMaterial, options.credentialsDir, options.homeDir);
  const source: "env" | "key-file" = hasKeyFile ? "key-file" : "env";
  let disposed = false;

  return {
    available: true,
    source,
    async isAsyncEncryptionAvailable() {
      return !disposed;
    },
    async encryptStringAsync(plaintext: string): Promise<Uint8Array> {
      if (disposed) throw new Error("Credential crypto disposed");
      if (plaintext.length === 0) throw new Error("Credential plaintext must not be empty");
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(MAGIC);
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([MAGIC, iv, tag, body]);
    },
    async decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
      if (disposed) throw new Error("Credential crypto disposed");
      const minLen = MAGIC.byteLength + IV_BYTES + TAG_BYTES + 1;
      if (encrypted.byteLength < minLen) {
        throw new Error("Encrypted payload truncated");
      }
      if (!encrypted.subarray(0, MAGIC.byteLength).equals(MAGIC)) {
        throw new Error("Unsupported encrypted payload header (not a headless SKM1 credential)");
      }
      const ivStart = MAGIC.byteLength;
      const tagStart = ivStart + IV_BYTES;
      const bodyStart = tagStart + TAG_BYTES;
      const iv = encrypted.subarray(ivStart, tagStart);
      const tag = encrypted.subarray(tagStart, bodyStart);
      const body = encrypted.subarray(bodyStart);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(MAGIC);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
      return { result: plaintext, shouldReEncrypt: false };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      key.fill(0);
    },
  };
}
