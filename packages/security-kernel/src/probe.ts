import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Platform } from "@capsa/shared-types";

export const STRONG_PRIMITIVES = [
  "bwrap",
  "seccomp-bpf",
  "landlock",
  "cgroups-v2",
  "user-namespace",
] as const;

export type StrongPrimitive = (typeof STRONG_PRIMITIVES)[number];

/** Present on every Phase 0 report. Execution is not implemented, so the level stays `none`. */
export const SANDBOX_ENFORCEMENT_GAP = "sandbox-enforcement";

export interface PrimitiveProbe {
  readonly present: boolean;
  readonly evidence: string;
}

export type HostPrimitiveReport = Readonly<Record<StrongPrimitive, PrimitiveProbe>>;

export function currentPlatform(): Platform {
  switch (process.platform) {
    case "linux":
      return "linux";
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    default:
      throw new Error(`Unsupported platform ${process.platform}.`);
  }
}

function readText(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function probeBwrap(): PrimitiveProbe {
  const found = spawnSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8", timeout: 2000 });
  const path = found.stdout.trim();
  if (found.status === 0 && path.length > 0) {
    return { present: true, evidence: path };
  }
  return { present: false, evidence: "bwrap is not on PATH" };
}

function probeSeccomp(): PrimitiveProbe {
  const text = readText("/proc/sys/kernel/seccomp/actions_avail");
  if (text === undefined) {
    return { present: false, evidence: "/proc/sys/kernel/seccomp/actions_avail is not readable" };
  }
  const present = text.includes("kill_process") || text.includes("errno");
  return {
    present,
    evidence: present
      ? "seccomp actions_avail is readable"
      : "seccomp actions_avail has no enforcing action",
  };
}

function probeLandlock(): PrimitiveProbe {
  const lsm = readText("/sys/kernel/security/lsm");
  if (lsm === undefined) {
    return { present: false, evidence: "/sys/kernel/security/lsm is not readable" };
  }
  const present = lsm.split(",").some((entry) => entry.trim() === "landlock");
  return {
    present,
    evidence: present ? "landlock is in the active LSM list" : `active LSMs: ${lsm.trim()}`,
  };
}

function probeCgroupV2(): PrimitiveProbe {
  const controllers = readText("/sys/fs/cgroup/cgroup.controllers");
  const mounts = readText("/proc/mounts");
  if (controllers === undefined || mounts === undefined) {
    return { present: false, evidence: "cgroup v2 controllers or mount table is not readable" };
  }
  const mounted = mounts.split("\n").some((line) => {
    const fields = line.split(" ");
    return fields[1] === "/sys/fs/cgroup" && fields[2] === "cgroup2";
  });
  return {
    present: mounted && controllers.trim().length > 0,
    evidence: mounted
      ? `cgroup2 mounted at /sys/fs/cgroup (${controllers.trim()})`
      : "cgroup2 is not mounted at /sys/fs/cgroup",
  };
}

function probeUserNamespace(): PrimitiveProbe {
  const result = spawnSync("unshare", ["--user", "--map-root-user", "true"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status === 0) {
    return { present: true, evidence: "unshare --user --map-root-user exited 0" };
  }
  const detail = (
    result.stderr ||
    result.stdout ||
    result.error?.message ||
    "unshare failed"
  ).trim();
  return { present: false, evidence: detail };
}

export function probeHostPrimitives(): HostPrimitiveReport {
  if (process.platform !== "linux") {
    const evidence = `host primitive not probed on ${process.platform}`;
    return {
      bwrap: { present: false, evidence },
      "seccomp-bpf": { present: false, evidence },
      landlock: { present: false, evidence },
      "cgroups-v2": { present: false, evidence },
      "user-namespace": { present: false, evidence },
    };
  }
  return {
    bwrap: probeBwrap(),
    "seccomp-bpf": probeSeccomp(),
    landlock: probeLandlock(),
    "cgroups-v2": probeCgroupV2(),
    "user-namespace": probeUserNamespace(),
  };
}
