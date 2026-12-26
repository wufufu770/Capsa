import { createHash } from "node:crypto";

export function shortcutId(prefix: string): string {
  return `${prefix}_${createHash("sha256")
    .update(`${Date.now()}-${Math.random()}-${process.hrtime.bigint()}`)
    .digest("base64url")
    .slice(0, 12)}`;
}
