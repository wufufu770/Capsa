import type { StrongPrimitive } from "./probe.js";

export const LINUX_STRONG_MATRIX = [
  {
    id: "syscall_profile",
    title: "允许 Syscall 画像（seccomp-bpf）",
    mechanism:
      "默认拒绝白名单；显式禁止 ptrace、bpf、userfaultfd、io_uring_setup、mount/umount2、keyctl、kexec_load、clone(CLONE_NEWUSER)",
    requiredCase: "沙箱内尝试调用被禁 syscall 100% 返回 EPERM/SIGSYS 并记审计",
    primitive: "seccomp-bpf",
  },
  {
    id: "fd_leak",
    title: "文件描述符防泄露（FD Leak）",
    mechanism:
      "启动子进程前 close_range(3, ~0U, CLOSE_RANGE_CLOEXEC)，控制面敏感 FD 强制 O_CLOEXEC",
    requiredCase: "沙箱内遍历 /proc/self/fd 仅见 stdin/stdout/stderr 与显式声明的管道，0 泄露",
    primitive: null,
  },
  {
    id: "path_symlink_hardlink_toctou",
    title: "路径 / 符号链接 / 硬链接 / TOCTOU",
    mechanism:
      "挂载前 realpath；沙箱内 openat2(RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH)；只读分支只挂载 read_set 脱敏子集",
    requiredCase: "符号链接逃逸、硬链接指向工作区外、并发目录替换（TOCTOU）100% 失败",
    primitive: "bwrap",
  },
  {
    id: "subprocess_reaping",
    title: "子进程树必回收（Reaping）",
    mechanism:
      "独立 PID namespace + PR_SET_PDEATHSIG(SIGKILL) + 每次执行绑定独立 cgroup v2，超时写入 cgroup.kill",
    requiredCase: "fork 炸弹与脱离终端的后台进程在超时或取消后 100ms 内 0 残留",
    primitive: "cgroups-v2",
  },
  {
    id: "network_isolation",
    title: "全栈网络隔离",
    mechanism:
      "默认 --unshare-net；禁止透传 HTTP_PROXY/HTTPS_PROXY；隔离 IPC/mount 命名空间以封堵 Unix socket 与抽象 socket",
    requiredCase: "IPv4、IPv6、原始 DNS、代理环境变量、Unix socket 与抽象 socket 探测 100% 失败",
    primitive: "bwrap",
  },
  {
    id: "fail_closed",
    title: "Fail-Closed 降级规则",
    mechanism: "bwrap、seccomp、Landlock、cgroup 任一原语初始化失败时拒绝静默执行",
    requiredCase: "缺权限或内核禁用 Landlock 时工具调用被拒，会话徽章切为 Limited",
    primitive: null,
  },
] as const satisfies readonly {
  readonly id: string;
  readonly title: string;
  readonly mechanism: string;
  readonly requiredCase: string;
  readonly primitive: StrongPrimitive | null;
}[];

export type SandboxMatrixId = (typeof LINUX_STRONG_MATRIX)[number]["id"];
