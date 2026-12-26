import { isIP } from "node:net";
import { matchDomain } from "./policy.ts";
/**
 * Authorized engagement scope: the network targets a task is allowed to touch
 * (domains, IPs or CIDR ranges). Scope is an *additional* restriction on top of
 * policy - both must allow a target - and it is never a replacement for policy.
 */
export type ScopeMatch = "in_scope" | "out_of_scope" | "no_scope";

/** Parse `10.0.0.0/8` into network bytes + prefix length. Returns null when invalid. */
function parseCidr(cidr: string): { family: 4 | 6; bytes: number[]; prefix: number } | null {
  const [addr, prefixRaw] = cidr.split("/");
  if (!addr || prefixRaw === undefined) return null;
  const family = isIP(addr);
  if (family === 0) return null;
  const ipFamily = family === 4 ? 4 : 6;
  const prefix = Number(prefixRaw);
  const maxPrefix = family === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return null;
  const bytes = family === 4
    ? addr.split(".").map((p) => Number(p))
    : expandIpv6(addr);
  if (bytes.length === 0) return null;
  return { family: ipFamily, bytes, prefix };
}

/** Expand an IPv6 address into 16 bytes (handles `::` and embedded IPv4). */
function expandIpv6(addr: string): number[] {
  let text = addr.split("%")[0]!;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const octets = v4[1]!.split(".").map((n) => Number(n));
    text = text.slice(0, -v4[1]!.length) + `${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const [head, tail] = text.includes("::") ? text.split("::") : [text, undefined];
  const parse = (part: string | undefined): number[] => {
    if (!part) return [];
    const out: number[] = [];
    for (const group of part.split(":")) {
      if (group === "") continue;
      const value = Number.parseInt(group, 16);
      if (!Number.isFinite(value)) return [];
      out.push((value >> 8) & 0xff, value & 0xff);
    }
    return out;
  };
  const headBytes = parse(head);
  const tailBytes = tail === undefined ? [] : parse(tail);
  if (tail === undefined) return headBytes.length === 16 ? headBytes : [];
  const missing = 16 - headBytes.length - tailBytes.length;
  if (missing < 0) return [];
  return [...headBytes, ...new Array<number>(missing).fill(0), ...tailBytes];
}

function ipInCidr(ip: string, cidr: { family: 4 | 6; bytes: number[]; prefix: number }): boolean {
  const family = isIP(ip);
  if (family === 0 || family !== cidr.family) return false;
  const bytes = family === 4 ? ip.split(".").map((p) => Number(p)) : expandIpv6(ip);
  if (bytes.length !== cidr.bytes.length) return false;
  let remaining = cidr.prefix;
  for (let i = 0; i < bytes.length && remaining > 0; i += 1) {
    const bits = Math.min(8, remaining);
    const mask = (0xff << (8 - bits)) & 0xff;
    if ((bytes[i]! & mask) !== (cidr.bytes[i]! & mask)) return false;
    remaining -= bits;
  }
  return true;
}

/**
 * Classify a target against the authorized scope.
 *
 * - `no_scope`: the task has no scope at all (callers decide whether to ask).
 * - `in_scope`: target matches an entry (domain glob, exact IP or CIDR).
 * - `out_of_scope`: scope exists but the target is not covered.
 */
export function matchScope(scope: readonly string[], target: string): ScopeMatch {
  const entries = scope.map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
  if (entries.length === 0) return "no_scope";
  const t = target.trim().toLowerCase().replace(/\.$/, "");
  if (!t) return "out_of_scope";
  for (const entry of entries) {
    if (entry.includes("/")) {
      const cidr = parseCidr(entry);
      if (cidr && ipInCidr(t, cidr)) return "in_scope";
      continue;
    }
    if (isIP(entry) && isIP(t)) {
      if (entry === t) return "in_scope";
      continue;
    }
    // Host entry: exact host, `*.suffix` or glob. A bare IP-looking target is
    // also matched against a host entry for convenience (e.g. `127.0.0.1`).
    if (matchDomain(entry, t)) return "in_scope";
  }
  return "out_of_scope";
}

/** Normalize a scope entry typed by a user; returns null when it is not a valid target. */
export function normalizeScopeEntry(raw: string): string | null {
  const entry = raw.trim().toLowerCase();
  if (!entry) return null;
  if (entry.includes("/")) return parseCidr(entry) ? entry : null;
  if (isIP(entry)) return entry;
  // Domain-ish: labels separated by dots, optional wildcard prefix.
  if (/^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(entry)) return entry;
  return null;
}

/** Hostname of a URL or bare target (`https://a.b:8443/x` -> `a.b`). */
export function targetHost(target: string): string {
  const raw = target.trim();
  if (!raw) return "";
  if (!raw.includes("://")) {
    // Bare host, maybe with port or path; `[::1]:8080` keeps the IPv6 literal.
    const bracketed = /^\[([^\]]+)\]/.exec(raw);
    if (bracketed) return bracketed[1]!.toLowerCase();
    return raw.split(":")[0]!.split("/")[0]!.toLowerCase();
  }
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export interface NetworkTargetInput {
  /** The URL or host the agent wants to reach. */
  target: string;
  /** Authorized scope entries of the current task. */
  scope: readonly string[];
  /** Policy verdict for the target (already evaluated by the caller). */
  policyAllows: boolean;
  policyReason?: string;
  /** The user explicitly confirmed this out-of-scope target for this call. */
  userConfirmed?: boolean;
}

export interface NetworkTargetVerdict {
  allowed: boolean;
  host: string;
  scope: ScopeMatch;
  decision: "allow" | "deny" | "ask";
  reason: string;
}

/**
 * Combine scope and policy for one network target. Both must allow it:
 * a target inside the scope but denied by policy is still denied, and a
 * policy-allowed target outside the scope needs explicit user confirmation.
 */
export function authorizeNetworkTarget(input: NetworkTargetInput): NetworkTargetVerdict {
  const host = targetHost(input.target);
  const scope = matchScope(input.scope, host);
  if (!host) {
    return { allowed: false, host, scope, decision: "deny", reason: "invalid network target" };
  }
  if (!input.policyAllows) {
    return { allowed: false, host, scope, decision: "deny", reason: input.policyReason ?? `network target denied by policy: ${host}` };
  }
  if (scope === "out_of_scope") {
    if (input.userConfirmed) {
      return { allowed: true, host, scope, decision: "allow", reason: `out of scope but confirmed by the user: ${host}` };
    }
    return { allowed: false, host, scope, decision: "ask", reason: `target is outside the authorized scope: ${host}` };
  }
  if (scope === "no_scope") {
    if (input.userConfirmed) {
      return { allowed: true, host, scope, decision: "allow", reason: `no scope set but confirmed by the user: ${host}` };
    }
    return { allowed: false, host, scope, decision: "ask", reason: `no authorized scope set for this task; add one with /scope add ${host} or confirm` };
  }
  return { allowed: true, host, scope, decision: "allow", reason: `in scope: ${host}` };
}
