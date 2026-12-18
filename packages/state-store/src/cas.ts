import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CasIntegrityError, StateStoreError } from "./errors.js";
import { ensurePrivateDir } from "./sqlite.js";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface CasObject {
  readonly sha256: string;
  readonly byteSize: number;
  /** `sha256/<ab>/<rest>` using forward slashes. */
  readonly relativePath: string;
}

export function assertSha256(sha256: string): void {
  if (!SHA256_HEX.test(sha256)) {
    throw new CasIntegrityError(sha256, `CAS id ${sha256} is not 64 lowercase hex characters.`);
  }
}

export function casRelativePath(sha256: string): string {
  assertSha256(sha256);
  return `sha256/${sha256.slice(0, 2)}/${sha256.slice(2)}`;
}

/**
 * Single-track content-addressed store.
 * Write order is temp file, fsync, rename, then a read-back hash check.
 * Existing objects are immutable.
 */
export class CasStore {
  constructor(private readonly root: string) {
    ensurePrivateDir(root);
  }

  put(bytes: Uint8Array): CasObject {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const relativePath = casRelativePath(sha256);
    const finalPath = this.absolutePath(relativePath);
    const directory = dirname(finalPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);

    if (existsSync(finalPath)) {
      this.assertFileHash(finalPath, sha256);
      return { sha256, byteSize: bytes.byteLength, relativePath };
    }

    const temporary = join(directory, `.${sha256}.${process.pid}.${randomUUID()}.tmp`);
    const fd = openSync(temporary, "w", 0o600);
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, finalPath);
    chmodSync(finalPath, 0o600);
    this.fsyncDirectory(directory);
    this.assertFileHash(finalPath, sha256);
    return { sha256, byteSize: bytes.byteLength, relativePath };
  }

  get(sha256: string): Uint8Array {
    const relativePath = casRelativePath(sha256);
    const finalPath = this.absolutePath(relativePath);
    if (!existsSync(finalPath)) {
      throw new StateStoreError("CAS_NOT_FOUND", `CAS object ${sha256} is not in the store.`);
    }
    return this.assertFileHash(finalPath, sha256);
  }

  verify(sha256: string): boolean {
    try {
      this.get(sha256);
      return true;
    } catch {
      return false;
    }
  }

  private absolutePath(relativePath: string): string {
    const parts = relativePath.split("/");
    return join(this.root, ...parts);
  }

  private assertFileHash(filePath: string, sha256: string): Uint8Array {
    const bytes = new Uint8Array(readFileSync(filePath));
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256) {
      throw new CasIntegrityError(sha256, `CAS object ${sha256} is stored as ${actual}.`);
    }
    return bytes;
  }

  private fsyncDirectory(directory: string): void {
    const fd = openSync(directory, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
