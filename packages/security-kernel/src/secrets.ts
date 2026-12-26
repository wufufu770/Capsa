import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";

/** OS keyring abstraction (Keychain / Secret Service / Credential Manager). */
export interface KeyringBackend {
  available(): boolean;
  get(service: string, account: string): Promise<string | null> | string | null;
  set(service: string, account: string, value: string): Promise<void> | void;
  delete(service: string, account: string): Promise<boolean> | boolean;
  list?(service: string): Promise<string[]> | string[];
}

export class MemoryKeyring implements KeyringBackend {
  private readonly store = new Map<string, string>();

  private key(service: string, account: string): string {
    return `${service}:${account}`;
  }

  available(): boolean {
    return true;
  }

  get(service: string, account: string): string | null {
    return this.store.get(this.key(service, account)) ?? null;
  }

  set(service: string, account: string, value: string): void {
    this.store.set(this.key(service, account), value);
  }

  delete(service: string, account: string): boolean {
    return this.store.delete(this.key(service, account));
  }

  list(service: string): string[] {
    const prefix = `${service}:`;
    return [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }
}

export class UnavailableKeyring implements KeyringBackend {
  available(): boolean {
    return false;
  }

  get(): null {
    return null;
  }

  set(): void {
    throw new SecretStoreError("system keyring is unavailable");
  }

  delete(): boolean {
    return false;
  }
}

/** Command timeout for system keyring invocations. */
const KEYRING_TIMEOUT_MS = 5000;

export type KeyringAction = "get" | "set" | "delete";

export interface KeyringCommand {
  cmd: string;
  args: string[];
}

/** Binary backing the system keyring, or null when the platform is unsupported. */
function keyringBinary(platform: NodeJS.Platform): string | null {
  if (platform === "linux") return "secret-tool";
  if (platform === "darwin") return "security";
  return null;
}

/**
 * Map a keyring action to the platform command that implements it.
 *
 * Pure and side-effect free so the mapping can be tested without touching the
 * real keyring. For `set`, Linux reads the value from stdin while macOS expects
 * it as the final argv element (appended by `CommandKeyring.set`), so the value
 * is never part of this template.
 */
export function buildKeyringCommand(
  platform: NodeJS.Platform,
  action: KeyringAction,
  service: string,
  account: string,
): KeyringCommand | null {
  if (!service || !account) return null;
  if (platform === "linux") {
    switch (action) {
      case "get":
        return { cmd: "secret-tool", args: ["lookup", "service", service, "account", account] };
      case "set":
        return { cmd: "secret-tool", args: ["store", "--label=capsa", service, account] };
      case "delete":
        return { cmd: "secret-tool", args: ["clear", service, account] };
    }
  }
  if (platform === "darwin") {
    switch (action) {
      case "get":
        return { cmd: "security", args: ["find-generic-password", "-s", service, "-a", account, "-w"] };
      case "set":
        return { cmd: "security", args: ["add-generic-password", "-U", "-s", service, "-a", account, "-w"] };
      case "delete":
        return { cmd: "security", args: ["delete-generic-password", "-s", service, "-a", account] };
    }
  }
  // Windows (Credential Manager) is not supported: no shelling out to cmdkey.
  return null;
}

export interface CommandKeyringOptions {
  platform?: NodeJS.Platform;
  /** Probes whether a binary exists; must never throw. Defaults to which/where. */
  probe?: (cmd: string) => boolean;
}

/** Default probe: `which` on POSIX, `where` on Windows, wrapped so it cannot throw. */
function defaultKeyringProbe(cmd: string, platform: NodeJS.Platform): boolean {
  try {
    const locator = platform === "win32" ? "where" : "which";
    const result = spawnSync(locator, [cmd], { encoding: "utf8", timeout: KEYRING_TIMEOUT_MS });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Keyring backend that shells out to the OS credential store:
 *  - Linux: libsecret `secret-tool`
 *  - macOS: `security` (Keychain)
 *  - Windows: unsupported (`available()` returns false)
 *
 * Secret values are never logged or embedded in error messages.
 */
export class CommandKeyring implements KeyringBackend {
  private readonly platform: NodeJS.Platform;
  private readonly probe: (cmd: string) => boolean;

  constructor(opts: CommandKeyringOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.probe = opts.probe ?? ((cmd) => defaultKeyringProbe(cmd, this.platform));
  }

  available(): boolean {
    const binary = keyringBinary(this.platform);
    if (!binary) return false;
    try {
      return this.probe(binary);
    } catch {
      return false;
    }
  }

  get(service: string, account: string): string | null {
    const command = buildKeyringCommand(this.platform, "get", service, account);
    if (!command) return null;
    try {
      const out = execFileSync(command.cmd, command.args, {
        encoding: "utf8",
        timeout: KEYRING_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const value = out.replace(/\r?\n$/, "");
      return value.length > 0 ? value : null;
    } catch {
      // Missing entry, locked keyring, or absent binary: report "no secret".
      return null;
    }
  }

  set(service: string, account: string, value: string): void {
    const command = buildKeyringCommand(this.platform, "set", service, account);
    if (!command) throw new SecretStoreError("system keyring is not supported on this platform");
    try {
      if (this.platform === "darwin") {
        // `security -w` takes the password as the last argument.
        execFileSync(command.cmd, [...command.args, value], {
          timeout: KEYRING_TIMEOUT_MS,
          stdio: ["ignore", "ignore", "ignore"],
        });
      } else {
        execFileSync(command.cmd, command.args, {
          input: value,
          timeout: KEYRING_TIMEOUT_MS,
          stdio: ["pipe", "ignore", "ignore"],
        });
      }
    } catch {
      // Intentionally generic: never echo the value or the child's stderr.
      throw new SecretStoreError(`failed to store secret "${account}" in the system keyring`);
    }
  }

  delete(service: string, account: string): boolean {
    const command = buildKeyringCommand(this.platform, "delete", service, account);
    if (!command) return false;
    try {
      execFileSync(command.cmd, command.args, {
        timeout: KEYRING_TIMEOUT_MS,
        stdio: ["ignore", "ignore", "ignore"],
      });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Detect a usable system keyring. Returns a `CommandKeyring` only when the
 * platform binary is present and probing succeeds, otherwise `undefined` so
 * callers fall back to encrypted file storage.
 */
export function detectSystemKeyring(opts: CommandKeyringOptions = {}): CommandKeyring | undefined {
  const keyring = new CommandKeyring(opts);
  return keyring.available() ? keyring : undefined;
}

export class SecretStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretStoreError";
  }
}

export const CREDENTIALS_FILE = "credentials.enc";
export const MASTER_KEY_FILE = "master.key";

export interface SecretBrokerOptions {
  /** State/config directory (e.g. `~/.config/capsa`); created with mode 0700. */
  dir: string;
  /** Keyring service namespace (default `capsa`). */
  service?: string;
  /** Optional keyring backend; when absent/unavailable, falls back to encrypted file storage. */
  keyring?: KeyringBackend;
  /** Optional 32-byte AES-256 key (tests/embedding). Otherwise `master.key` is generated (0600). */
  masterKey?: Buffer;
}

interface EncryptedEntry {
  iv: string;
  tag: string;
  data: string;
}

interface CredentialsFile {
  version: 1;
  algorithm: "aes-256-gcm";
  entries: Record<string, EncryptedEntry>;
}

/**
 * SecretBroker (spec §7.2 / §7.11):
 *  - prefers an injected OS keyring backend;
 *  - falls back to `credentials.enc` encrypted with AES-256-GCM, file mode 0600
 *    in a 0700 directory, with per-entry AAD binding the secret name.
 */
export class SecretBroker {
  private readonly dir: string;
  private readonly service: string;
  private readonly keyring: KeyringBackend;
  private readonly injectedMasterKey?: Buffer;

  constructor(opts: SecretBrokerOptions) {
    if (!opts.dir) throw new SecretStoreError("secret broker dir is required");
    this.dir = opts.dir;
    this.service = opts.service ?? "capsa";
    this.keyring = opts.keyring ?? new UnavailableKeyring();
    if (opts.masterKey) {
      if (opts.masterKey.length !== 32) throw new SecretStoreError("masterKey must be 32 bytes for AES-256-GCM");
      this.injectedMasterKey = Buffer.from(opts.masterKey);
    }
  }

  mode(): "keyring" | "file" {
    return this.keyringAvailable() ? "keyring" : "file";
  }

  get credentialsPath(): string {
    return join(this.dir, CREDENTIALS_FILE);
  }

  get masterKeyPath(): string {
    return join(this.dir, MASTER_KEY_FILE);
  }

  async setSecret(name: string, value: string): Promise<void> {
    if (!name) throw new SecretStoreError("secret name is required");
    if (this.keyringAvailable()) {
      await this.keyring.set(this.service, name, value);
      return;
    }
    const key = this.loadMasterKey();
    const file = this.readCredentialsFile();
    file.entries[name] = this.encrypt(key, name, value);
    this.writeCredentialsFile(file);
  }

  async getSecret(name: string): Promise<string | null> {
    if (!name) return null;
    if (this.keyringAvailable()) {
      const value = await this.keyring.get(this.service, name);
      return value ?? null;
    }
    const file = this.readCredentialsFile();
    const entry = file.entries[name];
    if (!entry) return null;
    const key = this.loadMasterKey();
    return this.decrypt(key, name, entry);
  }

  async deleteSecret(name: string): Promise<boolean> {
    if (this.keyringAvailable()) {
      return Boolean(await this.keyring.delete(this.service, name));
    }
    const file = this.readCredentialsFile();
    if (!(name in file.entries)) return false;
    delete file.entries[name];
    this.writeCredentialsFile(file);
    return true;
  }

  async listSecrets(): Promise<string[]> {
    if (this.keyringAvailable()) {
      return this.keyring.list ? await this.keyring.list(this.service) : [];
    }
    return Object.keys(this.readCredentialsFile().entries);
  }

  /** Return only explicitly requested secrets (scoped injection). */
  async resolveScoped(names: readonly string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const name of names) {
      const value = await this.getSecret(name);
      if (value !== null) out[name] = value;
    }
    return out;
  }

  private keyringAvailable(): boolean {
    try {
      return this.keyring.available();
    } catch {
      return false;
    }
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      // best effort
    }
  }

  private loadMasterKey(): Buffer {
    if (this.injectedMasterKey) return this.injectedMasterKey;
    this.ensureDir();
    if (existsSync(this.masterKeyPath)) {
      const decoded = Buffer.from(readFileSync(this.masterKeyPath, "utf8").trim(), "base64");
      if (decoded.length !== 32) throw new SecretStoreError("master.key is corrupted (expected 32 bytes)");
      try {
        chmodSync(this.masterKeyPath, 0o600);
      } catch {
        // best effort
      }
      return decoded;
    }
    const key = randomBytes(32);
    try {
      writeFileSync(this.masterKeyPath, key.toString("base64"), { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (err) {
      // Only a concurrent creator is recoverable; a read-only dir must not
      // recurse forever.
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return this.loadMasterKey();
      throw new SecretStoreError(`cannot write master.key: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      chmodSync(this.masterKeyPath, 0o600);
    } catch {
      // best effort
    }
    return key;
  }

  private readCredentialsFile(): CredentialsFile {
    if (!existsSync(this.credentialsPath)) {
      return { version: 1, algorithm: "aes-256-gcm", entries: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.credentialsPath, "utf8"));
    } catch {
      throw new SecretStoreError("credentials.enc is not valid JSON");
    }
    if (!parsed || typeof parsed !== "object") throw new SecretStoreError("credentials.enc is malformed");
    const rec = parsed as Partial<CredentialsFile>;
    if (rec.version !== 1 || rec.algorithm !== "aes-256-gcm" || !rec.entries || typeof rec.entries !== "object") {
      throw new SecretStoreError("credentials.enc has an unsupported format");
    }
    return { version: 1, algorithm: "aes-256-gcm", entries: { ...rec.entries } };
  }

  private writeCredentialsFile(file: CredentialsFile): void {
    this.ensureDir();
    const tmp = join(this.dir, `.${CREDENTIALS_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(tmp, JSON.stringify(file), { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best effort
    }
    renameSync(tmp, this.credentialsPath);
    try {
      chmodSync(this.credentialsPath, 0o600);
    } catch {
      // best effort
    }
  }

  private encrypt(key: Buffer, name: string, value: string): EncryptedEntry {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(name, "utf8"));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return { iv: iv.toString("base64"), tag: tag.toString("base64"), data: data.toString("base64") };
  }

  private decrypt(key: Buffer, name: string, entry: EncryptedEntry): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(entry.iv, "base64"), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(name, "utf8"));
      decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(entry.data, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretStoreError(`failed to decrypt secret "${name}" (wrong key or tampered data)`);
    }
  }
}
