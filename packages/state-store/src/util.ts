import { createHash } from "node:crypto";

/** Canonical JSON: recursive object-key sort, stable for hashing and equality. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] === undefined) continue;
      out[key] = sortValue(obj[key]);
    }
    return out;
  }
  return value;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Short deterministic id with a prefix, e.g. `tsk_01J8ZK3M`. */
export function shortId(prefix: string, seed?: string): string {
  const random = seed ?? `${Date.now()}-${Math.random()}-${process.hrtime.bigint()}`;
  return `${prefix}_${createHash("sha256").update(random).digest("base64url").slice(0, 12)}`;
}

export function nowIso(clock: () => Date = () => new Date()): string {
  return clock().toISOString();
}
