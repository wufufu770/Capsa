import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { sha256Hex, shortId } from "./util.ts";
import type { TaintLevel, TrustClass } from "@capsa/shared-types";

export type ArtifactKind =
  | "file_snapshot"
  | "subset_snapshot"
  | "tool_output"
  | "diff"
  | "plan"
  | "image"
  | "user_paste"
  | "project_doc"
  | "handoff_raw"
  | "checkpoint_file"
  | "constraint_proposal"
  | "other";

/**
 * Manifest entry for one CAS artifact (spec §3.2 / §7.10).
 *
 * The CAS is a SINGLE TRACK: every piece of content entering context goes
 * through the same `put()` path. Trust class is metadata on the manifest, not a
 * separate storage path. The same content may be referenced by several
 * manifests with different trust/taint metadata (dedupe by sha256).
 */
export interface Manifest {
  artifactId: string;
  sha256: string;
  byteSize: number;
  kind: ArtifactKind;
  origin: string;
  trustClass: TrustClass;
  taintLevel: TaintLevel;
  taintSources: string[];
  /** 1-based line numbers that were redacted before storing. */
  redactedLines: number[];
  /** When false, the content may be referenced but never re-read (e.g. excluded tool output). */
  rereadable: boolean;
  createdAt: string;
}

export interface PutOptions {
  kind: ArtifactKind;
  origin: string;
  trustClass: TrustClass;
  taintLevel?: TaintLevel;
  taintSources?: string[];
  redactedLines?: number[];
  rereadable?: boolean;
}

export interface CasOptions {
  /** Directory that will contain objects/ and manifests/. */
  root: string;
  now?: () => string;
  /** Hard cap for a single object (default 64 MiB). */
  maxObjectBytes?: number;
}

/**
 * Content-addressed store with per-artifact manifests.
 *
 * Layout:
 *   <root>/objects/sha256/<ab>/<cd>/<sha256>
 *   <root>/manifests/<artifactId>.json
 *
 * Writes are atomic (tmp + fsync + rename). Objects are content-addressed and
 * therefore immutable; manifests are metadata.
 */
export class ContentAddressedStore {
  private readonly root: string;
  private readonly now: () => string;
  private readonly maxObjectBytes: number;

  constructor(opts: CasOptions) {
    this.root = opts.root;
    this.now = opts.now ?? (() => new Date().toISOString());
    this.maxObjectBytes = opts.maxObjectBytes ?? 64 * 1024 * 1024;
  }

  private objectPath(sha: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      throw new CasError("invalid_sha256", `invalid sha256 digest: ${sha}`);
    }
    const base = resolve(this.root, "objects", "sha256");
    const target = resolve(base, sha.slice(0, 2), sha.slice(2, 4), sha);
    if (!target.startsWith(base + sep)) {
      throw new CasError("path_traversal", `object path escapes CAS root`);
    }
    return target;
  }

  private manifestPath(artifactId: string): string {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(artifactId)) {
      throw new CasError("invalid_artifact_id", `invalid artifact id: ${artifactId}`);
    }
    const base = resolve(this.root, "manifests");
    const target = resolve(base, `${artifactId}.json`);
    if (!target.startsWith(base + sep)) {
      throw new CasError("path_traversal", `manifest path escapes CAS root`);
    }
    return target;
  }

  /** Store content (expected to be redacted already) and return a manifest. */
  put(content: string | Uint8Array, opts: PutOptions): Manifest {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    if (bytes.byteLength > this.maxObjectBytes) {
      throw new CasError("object_too_large", `object exceeds ${this.maxObjectBytes} bytes (${bytes.byteLength})`);
    }
    const sha = sha256Hex(bytes);
    const objPath = this.objectPath(sha);
    const existed = existsSync(objPath);
    if (!existed) {
      this.atomicWrite(objPath, bytes);
    }
    const manifest: Manifest = {
      artifactId: shortId("art"),
      sha256: sha,
      byteSize: bytes.byteLength,
      kind: opts.kind,
      origin: opts.origin,
      trustClass: opts.trustClass,
      taintLevel: opts.taintLevel ?? "none",
      taintSources: opts.taintSources ?? [],
      redactedLines: opts.redactedLines ?? [],
      rereadable: opts.rereadable ?? true,
      createdAt: this.now(),
    };
    try {
      this.atomicWrite(this.manifestPath(manifest.artifactId), Buffer.from(JSON.stringify(manifest, null, 2), "utf8"));
    } catch (err) {
      if (!existed) {
        try {
          rmSync(objPath, { force: true });
        } catch {
          // best-effort rollback of newly written unreferenced object
        }
      }
      throw err;
    }
    return manifest;
  }

  getManifest(artifactId: string): Manifest | undefined {
    const path = this.manifestPath(artifactId);
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, "utf8")) as Manifest;
  }

  /** Read content by artifact id with integrity verification. Throws for non-rereadable or corrupt artifacts. */
  get(artifactId: string): string {
    const manifest = this.getManifest(artifactId);
    if (!manifest) throw new CasError("not_found", `artifact ${artifactId} not found`);
    if (!manifest.rereadable) throw new CasError("not_rereadable", `artifact ${artifactId} is not re-readable by policy`);
    const path = this.objectPath(manifest.sha256);
    if (!existsSync(path)) throw new CasError("object_missing", `object for ${artifactId} missing`);
    const bytes = readFileSync(path);
    if (sha256Hex(bytes) !== manifest.sha256) {
      throw new CasError("hash_mismatch", `object for ${artifactId} failed sha256 verification`);
    }
    if (bytes.byteLength !== manifest.byteSize) {
      throw new CasError("size_mismatch", `object for ${artifactId} size mismatch`);
    }
    return bytes.toString("utf8");
  }

  getBytes(artifactId: string): Buffer {
    const manifest = this.getManifest(artifactId);
    if (!manifest) throw new CasError("not_found", `artifact ${artifactId} not found`);
    const path = this.objectPath(manifest.sha256);
    if (!existsSync(path)) throw new CasError("object_missing", `object for ${artifactId} missing`);
    const bytes = readFileSync(path);
    if (sha256Hex(bytes) !== manifest.sha256) {
      throw new CasError("hash_mismatch", `object for ${artifactId} failed sha256 verification`);
    }
    if (bytes.byteLength !== manifest.byteSize) {
      throw new CasError("size_mismatch", `object for ${artifactId} size mismatch`);
    }
    return bytes;
  }

  /** Read raw bytes with rereadable + sha256 + byteSize verification. */
  getBytesVerified(artifactId: string): Buffer {
    const manifest = this.getManifest(artifactId);
    if (!manifest) throw new CasError("not_found", `artifact ${artifactId} not found`);
    if (!manifest.rereadable) throw new CasError("not_rereadable", `artifact ${artifactId} is not re-readable by policy`);
    const path = this.objectPath(manifest.sha256);
    if (!existsSync(path)) throw new CasError("object_missing", `object for ${artifactId} missing`);
    const bytes = readFileSync(path);
    if (sha256Hex(bytes) !== manifest.sha256) {
      throw new CasError("hash_mismatch", `object for ${artifactId} failed sha256 verification`);
    }
    if (bytes.byteLength !== manifest.byteSize) {
      throw new CasError("size_mismatch", `object for ${artifactId} size mismatch`);
    }
    return bytes;
  }

  /**
   * Delete a manifest (and its backing object only when no other manifest shares its sha256).
   * Refuses deletion when `isReferenced(artifactId)` returns true so active/compacted
   * image references are never dangling.
   */
  deleteArtifact(artifactId: string, opts?: { isReferenced?: (id: string) => boolean }): boolean {
    if (opts?.isReferenced?.(artifactId)) {
      throw new CasError("artifact_referenced", `artifact ${artifactId} is still referenced and cannot be deleted`);
    }
    const manifest = this.getManifest(artifactId);
    if (!manifest) return false;
    rmSync(this.manifestPath(artifactId), { force: true });
    const otherSharesHash = this.list().some((m) => m.sha256 === manifest.sha256);
    if (!otherSharesHash) {
      rmSync(this.objectPath(manifest.sha256), { force: true });
    }
    return true;
  }

  exists(sha: string): boolean {
    return existsSync(this.objectPath(sha));
  }

  /** List manifests whose kind matches, newest first. */
  list(kind?: ArtifactKind): Manifest[] {
    const dir = join(this.root, "manifests");
    if (!existsSync(dir)) return [];
    const out: Manifest[] = [];
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const m = JSON.parse(readFileSync(join(dir, entry), "utf8")) as Manifest;
        if (!kind || m.kind === kind) out.push(m);
      } catch {
        // Corrupt manifest: skip, integrity check reports it.
      }
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** Verify every manifest points at an existing object with matching hash. */
  verify(): { ok: boolean; checked: number; problems: string[] } {
    const problems: string[] = [];
    const manifests = this.list();
    for (const m of manifests) {
      const path = this.objectPath(m.sha256);
      if (!existsSync(path)) {
        problems.push(`${m.artifactId}: object missing`);
        continue;
      }
      const bytes = readFileSync(path);
      if (sha256Hex(bytes) !== m.sha256) problems.push(`${m.artifactId}: hash mismatch`);
      if (bytes.byteLength !== m.byteSize) problems.push(`${m.artifactId}: size mismatch`);
    }
    return { ok: problems.length === 0, checked: manifests.length, problems };
  }

  private atomicWrite(path: string, bytes: Uint8Array): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during rollback
      }
      rmSync(tmp, { force: true });
      throw err;
    }
    closeSync(fd);
    try {
      renameSync(tmp, path);
      // Make the rename itself durable: without a directory fsync a crash can
      // leave the object name without its content.
      try {
        const dirFd = openSync(dirname(path), "r");
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Directory fsync is unsupported on some filesystems.
      }
    } catch (err) {
      rmSync(tmp, { force: true });
      if (existsSync(path)) return; // concurrent writer won the race; content-addressed => identical
      throw err;
    }
  }
}

export class CasError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "CasError";
    this.code = code;
  }
}
