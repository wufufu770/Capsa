import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CapsaError } from "@capsa/shared-types";

export type SecretBackend = "keychain" | "encrypted-file";

export interface KeychainPort {
  available(): boolean;
  write(account: string, secret: string): boolean;
  read(account: string): string | null;
  delete(account: string): void;
}

export interface SecretBrokerOptions {
  readonly configDir: string;
  readonly allowKeychain?: boolean;
  readonly keychain?: KeychainPort;
  /** Optional passphrase mixed into the machine key. The passphrase is not stored. */
  readonly passphrase?: string;
}

interface EncodedEntry {
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

interface EncodedFile {
  version: 1;
  alg: "AES-256-GCM";
  entries: Record<string, EncodedEntry>;
}

const SERVICE = "capsa";

export class SecretBroker {
  private readonly configDir: string;
  private readonly keychain: KeychainPort | null;

  constructor(private readonly options: SecretBrokerOptions) {
    this.configDir = options.configDir;
    if (options.allowKeychain === false) {
      this.keychain = null;
    } else {
      this.keychain = options.keychain ?? new SecretToolKeychain();
    }
  }

  put(account: string, secret: string): { backend: SecretBackend } {
    assertAccount(account);
    if (secret.length === 0) {
      throw new CapsaError("SECRET", "A credential value is required.");
    }
    if (this.keychain?.available()) {
      const stored = this.keychain.write(account, secret);
      if (stored) return { backend: "keychain" };
    }
    this.writeFile(account, secret);
    return { backend: "encrypted-file" };
  }

  get(account: string): string | null {
    assertAccount(account);
    if (this.keychain?.available()) {
      const fromChain = this.keychain.read(account);
      if (fromChain !== null) return fromChain;
    }
    const file = this.readFile();
    const entry = file.entries[account];
    if (!entry) return null;
    return decryptEntry(entry, this.masterKey());
  }

  delete(account: string): void {
    assertAccount(account);
    this.keychain?.delete(account);
    const file = this.readFile();
    if (file.entries[account] === undefined) return;
    delete file.entries[account];
    this.persist(file);
  }

  /** Account names only. Secret values are never returned. */
  accounts(): string[] {
    return Object.keys(this.readFile().entries).sort();
  }

  private writeFile(account: string, secret: string): void {
    const file = this.readFile();
    file.entries[account] = encryptEntry(secret, this.masterKey());
    this.persist(file);
  }

  private readFile(): EncodedFile {
    const path = this.credentialsPath();
    if (!existsSync(path)) return { version: 1, alg: "AES-256-GCM", entries: {} };
    const parsed = JSON.parse(readFileSync(path, "utf8")) as EncodedFile;
    if (parsed.alg !== "AES-256-GCM" || parsed.version !== 1) {
      throw new CapsaError("SECRET", "Credential store uses an unsupported format.");
    }
    return parsed;
  }

  private persist(file: EncodedFile): void {
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    chmodSync(this.configDir, 0o700);
    const path = this.credentialsPath();
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  }

  private masterKey(): Buffer {
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    chmodSync(this.configDir, 0o700);
    const path = join(this.configDir, "machine.key");
    if (!existsSync(path)) {
      writeFileSync(path, randomBytes(32), { mode: 0o600 });
      chmodSync(path, 0o600);
    } else {
      chmodSync(path, 0o600);
    }
    const raw = readFileSync(path);
    if (raw.length !== 32) {
      throw new CapsaError("SECRET", "Machine key has an unexpected length.");
    }
    const passphrase = this.options.passphrase;
    if (passphrase === undefined || passphrase.length === 0) return raw;
    return scryptKey(passphrase, raw.subarray(0, 16));
  }

  private credentialsPath(): string {
    return join(this.configDir, "credentials.enc");
  }
}

export function credentialFileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

export class SecretToolKeychain implements KeychainPort {
  available(): boolean {
    const probe = spawnSync("secret-tool", ["--version"], { encoding: "utf8" });
    return probe.status === 0;
  }

  write(account: string, secret: string): boolean {
    const result = spawnSync(
      "secret-tool",
      ["store", "--label", `capsa ${account}`, "service", SERVICE, "account", account],
      { input: secret, encoding: "utf8" },
    );
    return result.status === 0;
  }

  read(account: string): string | null {
    const result = spawnSync("secret-tool", ["lookup", "service", SERVICE, "account", account], {
      encoding: "utf8",
    });
    if (result.status !== 0) return null;
    const value = result.stdout.replace(/\n$/, "");
    return value.length === 0 ? null : value;
  }

  delete(account: string): void {
    spawnSync("secret-tool", ["clear", "service", SERVICE, "account", account], {
      encoding: "utf8",
    });
  }
}

function encryptEntry(secret: string, key: Buffer): EncodedEntry {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), tag: tag.toString("base64"), ct: ct.toString("base64") };
}

function decryptEntry(entry: EncodedEntry, key: Buffer): string {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(entry.iv, "base64"));
    decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(entry.ct, "base64")),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  } catch {
    throw new CapsaError("SECRET", "Credential store authentication failed.");
  }
}

function scryptKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32);
}

function assertAccount(account: string): void {
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(account)) {
    throw new CapsaError("SECRET", "Credential account name is not allowed.");
  }
}
