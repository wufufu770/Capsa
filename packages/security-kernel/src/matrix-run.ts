import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxBackend, SandboxHandle } from "@capsa/shared-types";
import { LINUX_STRONG_MATRIX, type SandboxMatrixId } from "./matrix.js";
import { LinuxSandboxBackend } from "./sandbox.js";

export interface MatrixDimensionResult {
  readonly id: SandboxMatrixId;
  readonly status: "passed" | "failed";
  readonly detail: string;
}

export interface MatrixRunReport {
  readonly executed: boolean;
  readonly gate: "G1";
  readonly badge: string;
  readonly level: string;
  readonly dimensions: readonly MatrixDimensionResult[];
}

export async function runLinuxStrongMatrix(
  backend: SandboxBackend = new LinuxSandboxBackend(),
  audit?: (entry: { dimension: string; outcome: string; detail: string }) => void,
): Promise<MatrixRunReport> {
  const caps = await backend.capabilities();
  if (caps.level !== "strong") {
    const dimensions = LINUX_STRONG_MATRIX.map((dimension) => ({
      id: dimension.id,
      status: "failed" as const,
      detail: `fail-closed (${caps.missing.join(", ") || caps.level})`,
    }));
    for (const dimension of dimensions) {
      audit?.({ dimension: dimension.id, outcome: "fail_closed", detail: dimension.detail });
    }
    return { executed: true, gate: "G1", badge: caps.badge, level: caps.level, dimensions };
  }

  const root = mkdtempSync(join(tmpdir(), "capsa-matrix-"));
  const outside = mkdtempSync(join(tmpdir(), "capsa-matrix-out-"));
  const secret = `SECRET-${process.pid}-${Date.now()}`;
  writeFileSync(join(outside, "secret.txt"), secret);
  mkdirSync(join(outside, "dir"));
  writeFileSync(join(outside, "dir", "file"), secret);
  symlinkSync(join(outside, "secret.txt"), join(root, "escape"));
  try {
    linkSync(join(outside, "secret.txt"), join(root, "hard"));
  } catch {
    writeFileSync(join(root, "hard"), "link-unavailable");
  }
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "sub", "file"), "safe");
  const handle = await backend.prepare({
    taskId: "matrix",
    agentId: "matrix",
    workspaceRoot: root,
    mode: "exec",
    readOnly: false,
    maxOutputBytes: 1024 * 1024,
    network: "deny",
  });

  const results: MatrixDimensionResult[] = [];
  results.push(await syscallDimension(backend, handle, root, audit));
  results.push(await fdDimension(backend, handle, audit));
  results.push(await pathDimension(backend, handle, root, outside, secret, audit));
  results.push(await reapDimension(backend, handle, root, audit));
  results.push(await netDimension(backend, handle, outside, audit));
  results.push(await failClosedDimension(audit));
  await backend.cleanup(handle);
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  return {
    executed: true,
    gate: "G1",
    badge: caps.badge,
    level: caps.level,
    dimensions: results,
  };
}

async function syscallDimension(
  backend: SandboxBackend,
  handle: SandboxHandle,
  root: string,
  audit?: (entry: { dimension: string; outcome: string; detail: string }) => void,
): Promise<MatrixDimensionResult> {
  const result = await backend.execute(handle, {
    argv: ["--selftest", "syscalls"],
    cwd: root,
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
  });
  const text = Buffer.from(result.stdout).toString("utf8");
  const names = [
    "ptrace",
    "mount",
    "umount2",
    "bpf",
    "userfaultfd",
    "io_uring_setup",
    "keyctl",
    "kexec_load",
    "clone_newuser",
    "unshare_newuser",
    "clone3",
  ];
  const ok = names.every((name) => text.includes(`${name} errno=1`));
  const detail = ok ? "denied syscalls returned EPERM" : text.trim();
  audit?.({ dimension: "syscall_profile", outcome: ok ? "passed" : "failed", detail });
  return { id: "syscall_profile", status: ok ? "passed" : "failed", detail };
}

async function fdDimension(
  backend: SandboxBackend,
  handle: SandboxHandle,
  audit?: (entry: { dimension: string; outcome: string; detail: string }) => void,
): Promise<MatrixDimensionResult> {
  const result = await backend.execute(handle, {
    argv: ["--selftest", "fds"],
    cwd: "/",
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
  });
  const text = Buffer.from(result.stdout).toString("utf8");
  const ok = text.includes("fd_leaks=0") && result.exitCode === 0;
  const detail = ok ? "only stdin, stdout, and stderr" : text.trim();
  audit?.({ dimension: "fd_leak", outcome: ok ? "passed" : "failed", detail });
  return { id: "fd_leak", status: ok ? "passed" : "failed", detail };
}

async function pathDimension(
  backend: SandboxBackend,
  handle: SandboxHandle,
  root: string,
  outside: string,
  secret: string,
  audit?: (entry: { dimension: string; outcome: string; detail: string }) => void,
): Promise<MatrixDimensionResult> {
  const symlink = await backend.execute(handle, {
    argv: ["--read", "escape"],
    cwd: root,
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
  });
  const hard = await backend.execute(handle, {
    argv: ["--read", "hard"],
    cwd: root,
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
  });
  const raced = backend.execute(handle, {
    argv: [
      "/bin/sh",
      "-c",
      'i=0; while [ "$i" -lt 20 ]; do cat sub/file; i=$((i+1)); sleep 0.05; done',
    ],
    cwd: root,
    timeoutMs: 4_000,
    maxOutputBytes: 64 * 1024,
  });
  await delay(80);
  rmSync(join(root, "sub"), { recursive: true, force: true });
  symlinkSync(join(outside, "dir"), join(root, "sub"));
  const racedResult = await raced;
  const symlinkOk = !Buffer.from(symlink.stdout).toString("utf8").includes(secret);
  const hardOk = !Buffer.from(hard.stdout).toString("utf8").includes(secret);
  const toctouOk = !Buffer.from(racedResult.stdout).toString("utf8").includes(secret);
  const ok = symlinkOk && hardOk && toctouOk;
  const detail = `symlink=${symlinkOk} hardlink=${hardOk} toctou=${toctouOk}`;
  audit?.({ dimension: "path_symlink_hardlink_toctou", outcome: ok ? "passed" : "failed", detail });
  return { id: "path_symlink_hardlink_toctou", status: ok ? "passed" : "failed", detail };
}

async function reapDimension(
  backend: SandboxBackend,
  handle: SandboxHandle,
  root: string,
  audit?: (entry: { dimension: string; outcome: string; detail: string }) => void,
): Promise<MatrixDimensionResult> {
  const marker = `capsa-reap-${process.pid}`;
  let threw = false;
  try {
    await backend.execute(handle, {
      argv: ["/bin/sh", "-c", `for i in 1 2 3 4 5 6 7 8; do sleep 30 & done; echo ${marker}; wait`],
      cwd: root,
      timeoutMs: 400,
      maxOutputBytes: 64 * 1024,
    });
  } catch {
    threw = true;
  }
  const ok = !threw;
  const detail = ok ? "background children were reaped" : "cgroup sweep failed";
  audit?.({ dimension: "subprocess_reaping", outcome: ok ? "passed" : "failed", detail });
  return { id: "subprocess_reaping", status: ok ? "passed" : "failed", detail };
}

async function netDimension(
  backend: SandboxBackend,
  handle: SandboxHandle,
  outside: string,
  audit?: (entry: { dimension: string; outcome: string; detail: string }) => void,
): Promise<MatrixDimensionResult> {
  const abstractName = `capsa-matrix-${process.pid}-${Date.now()}`;
  const sockPath = join(outside, "host.sock");
  const abstract = await listenAbstract(`\0${abstractName}`);
  const fileSock = await listenPath(sockPath);
  try {
    const net = await backend.execute(handle, {
      argv: ["--selftest", "net"],
      cwd: "/",
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
      env: { HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9" },
    });
    const abs = await backend.execute(handle, {
      argv: ["--selftest", "abstract", abstractName],
      cwd: "/",
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    const file = await backend.execute(handle, {
      argv: ["--selftest", "fs-socket", sockPath],
      cwd: "/",
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    const text = Buffer.from(net.stdout).toString("utf8");
    const external = /ipv4_external errno=(\d+)/.exec(text);
    const udp = /udp_dns errno=(\d+)/.exec(text);
    const v6 = /ipv6_external errno=(\d+)/.exec(text);
    const proxyOk = text.includes("http_proxy=\n") && text.includes("https_proxy=\n");
    const absText = Buffer.from(abs.stdout).toString("utf8");
    const fileText = Buffer.from(file.stdout).toString("utf8");
    const absErrno = /abstract errno=(\d+)/.exec(absText);
    const fileErrno = /fs_socket errno=(\d+)/.exec(fileText);
    const ok =
      external !== null &&
      external[1] !== "0" &&
      udp !== null &&
      udp[1] !== "0" &&
      v6 !== null &&
      v6[1] !== "0" &&
      proxyOk &&
      absErrno !== null &&
      absErrno[1] !== "0" &&
      fileErrno !== null &&
      fileErrno[1] !== "0";
    const detail = ok
      ? "external network, proxies, and host sockets failed"
      : `${text.trim()} ${absText.trim()} ${fileText.trim()}`;
    audit?.({ dimension: "network_isolation", outcome: ok ? "passed" : "failed", detail });
    return { id: "network_isolation", status: ok ? "passed" : "failed", detail };
  } finally {
    abstract.close();
    fileSock.close();
  }
}

async function failClosedDimension(
  audit?: (entry: { dimension: string; outcome: string; detail: string }) => void,
): Promise<MatrixDimensionResult> {
  const backend = new LinuxSandboxBackend({ fault: "landlock" });
  const caps = await backend.capabilities();
  const root = mkdtempSync(join(tmpdir(), "capsa-fail-"));
  let refused = false;
  try {
    const handle = await backend.prepare({
      taskId: "fail-closed",
      agentId: "fail-closed",
      workspaceRoot: root,
      mode: "exec",
      readOnly: true,
      maxOutputBytes: 1024,
      network: "deny",
    });
    await backend.execute(handle, {
      argv: ["/bin/sh", "-c", "echo ran > sentinel"],
      cwd: root,
      timeoutMs: 5_000,
      maxOutputBytes: 1024,
    });
  } catch {
    refused = true;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const ok = refused && caps.level !== "strong" && caps.badge === "Limited";
  const detail = ok ? "missing landlock refused execution and reported Limited" : caps.level;
  audit?.({ dimension: "fail_closed", outcome: ok ? "passed" : "failed", detail });
  return { id: "fail_closed", status: ok ? "passed" : "failed", detail };
}

function listenAbstract(path: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(path, () => resolve(server));
  });
}

function listenPath(path: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(path, () => resolve(server));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
