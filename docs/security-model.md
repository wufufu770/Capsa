# 安全模型

Phase 5 记录威胁模型、平台保证和验证矩阵。它不是一次第三方审计结论。第三方外部安全审计尚未进行，因此不宣称 GA。

## 保护对象

| 编号 | 资产                                                 |
| ---- | ---------------------------------------------------- |
| A1   | 用户文件与密钥，包括工作区外路径和 `~/.config/capsa` |
| A2   | 任务、Ledger、Policy、控制面进程                     |
| A3   | Token 费用、全局花费、CPU、内存、磁盘、输出流        |
| A4   | 宿主进程、网络、其他用户的数据                       |
| A5   | 审计哈希链和槽位账本                                 |

## 威胁与控制

| 编号 | 来源                                   | 主要控制                                                                   | 阶段              |
| ---- | -------------------------------------- | -------------------------------------------------------------------------- | ----------------- |
| T1   | 仓库、网页、工具输出、粘贴里的恶意内容 | 五类信任；F 永不可作指令；Stage B 不写 D；双 Gateway；OS 沙箱              | Phase 1 起实施    |
| T2   | 幻觉或过度主动                         | ALLOW / ASK / DENY；检查点；整行 `quote_match`                             | Phase 1 起实施    |
| T3   | 恶意仓库针对控制面或只读分支           | 只读分支无通用进程；`openat2`；硬化 git                                    | Phase 1 / Phase 4 |
| T4   | 外发与脱敏预言机                       | 非 local 时 `restricted_paths` 不挂载；污点门控；脱敏行判 `unverifiable`   | Phase 1 / Phase 3 |
| T5   | Handoff 投毒                           | 整行观测；Runtime 上调 impact；Stage B 只做枚举裁决                        | Phase 4           |
| T6   | 扩展、MCP、项目配置放宽权限            | 权威配置在用户目录；项目配置只能收紧；MCP 工具定义 SHA-256 pin             | Phase 5           |
| T7   | 外部 Harness 进程                      | 进程级 capability + OS 沙箱；`runtime_observed` 与 `harness_reported` 分开 | Phase 5           |
| T8   | 误批准、符号链接绕过工作区锁           | 危险操作单次批准；`realpath` + `(dev, ino)` + `flock`                      | Phase 1 / Phase 2 |
| T9   | 崩溃与状态损坏                         | 两阶段 `pending_exec`；审计链；`integrity_check` 失败则 `quarantined`      | Phase 1           |

信任边界：控制面受用户信任。工作区内容、Native Branch、MCP、扩展和 外部 Harness Adapter 不受信任，不能挂载 State Store 或 `~/.config/capsa`。

不在范围内：内核或沙箱 0-day、宿主 root、模型供应商自身被攻破，以及用户把已经读到的普通文件主动改写后再发出去。正则脱敏不是那条路径的硬边界。

## 污点

等级 `none < internal < restricted`。

| `egress_class`       | 允许的最高污点 |
| -------------------- | -------------- |
| `local`              | `restricted`   |
| `private_enterprise` | `internal`     |
| `public_cloud`       | `none`         |

`vendor_cloud:<id>` 映射到 `public_cloud`。派生内容取输入中的最高污点，并记下受污来源。高于目标上限时抛出 `TaintBlockedError`。图片附件按 L3 进入 Model Gateway；不支持视觉的 Provider 必须明确拒绝，不得静默丢弃。

## Linux Strong 矩阵

Phase 1 的 G1 在 Linux 上跑过下面六项。`level` 只有在活体探针通过时才是 `strong`，徽章才是 `Native Secure`。

| 维度                              | 要证明的事                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| seccomp-bpf 画像                  | 被禁 syscall 返回 `EPERM` 或 `SIGSYS`，并写审计                                    |
| FD 防泄露                         | `/proc/self/fd` 里没有控制面的 SQLite、Keychain 或父目录句柄                       |
| 路径 / 符号链接 / 硬链接 / TOCTOU | `realpath` 之后，沙箱内 `openat2(RESOLVE_NO_SYMLINKS \| RESOLVE_BENEATH)`          |
| 子进程回收                        | PID namespace、`PR_SET_PDEATHSIG(SIGKILL)`、独立 cgroup v2，`cgroup.kill` 后无残留 |
| 网络隔离                          | `--unshare-net`，不继承代理变量，挡住文件系统 Unix socket 和抽象命名空间 socket    |
| Fail-closed                       | bwrap、seccomp、Landlock、cgroup 任一初始化失败则拒绝执行，徽章变为 `Limited`      |

Ubuntu 24.04 的非特权 user namespace 还受 AppArmor 约束。缺原语时不得静默退化执行。

## 平台保证

| 平台                               | 隔离机制                                                        | 实际 `level`           | 徽章            | 缺失时的行为                   |
| ---------------------------------- | --------------------------------------------------------------- | ---------------------- | --------------- | ------------------------------ |
| Linux x86_64 / arm64，活体探针通过 | bwrap + seccomp-bpf + Landlock + cgroups v2                     | `strong`               | `Native Secure` | 原生单 Agent 可执行            |
| Linux，缺任一 Strong 原语          | 拒绝执行                                                        | `limited` 或 `none`    | `Limited`       | fail-closed，不冒充 Strong     |
| macOS，存在 `sandbox-exec`         | Seatbelt，缺 cgroups v2 与细粒度网络控制                        | `degraded`             | `Limited`       | 诚实降级；要求 `strong` 时拒绝 |
| macOS，无 Seatbelt                 | 无 Linux Strong 原语                                            | `limited`              | `Limited`       | 列出缺失原语                   |
| Windows 原生 Win32                 | 不承诺 Strong                                                   | `limited`              | `Limited`       | 列出 `win32-strong` 等缺失项   |
| Windows + WSL2                     | 仅当进程实际跑在 WSL2 内的 Linux Strong 栈时才可能达到 `strong` | 原生进程仍为 `limited` | `Limited`       | 未走 WSL2 时固定 `Limited`     |

处于 `limited` / `degraded` / `none` 时：

- 顶栏徽章是 `Limited`
- 写操作与命令按更严审批处理
- 执行型验证器不可用，整行核验返回 `unverifiable`
- 调用方要求 `strong` 时直接拒绝

`External Isolated` 只用于 外部 Harness Adapter。外部适配器激活时，即使宿主沙箱是 Linux Strong，徽章也锁定为 `External Isolated`，不得显示 `Native Secure`。

## MCP、Skills 与 Hooks

- MCP 只读取 `~/.config/capsa/mcp.yaml`。工作区里的 MCP 文件会被忽略。
- MCP Server 经 `SandboxBackend` 以 stdio 隔离启动。
- 发现的工具定义（name + description + JSON schema）做 SHA-256 pin。pin 之后定义变化则 fail-closed。
- MCP 输出标记为 L3，并经过 Tool Gateway。
- Skills 只把 `name + description` 索引放进提示前缀。正文仅在 `/skill` 或 `load_skill` 时加载。
- Hooks 只从 `~/.config/capsa/hooks.yaml` 或 `~/.config/capsa/hooks/` 加载。工作区不能注册 Hook。`pre_tool` 可以收紧，不能放宽 Policy。

## 外部证据

- `runtime_observed`：控制面自己看到的 diff、快照哈希、沙箱审计。独立复核后可以进入验证。
- `harness_reported`：对方事件流里自报的命令、退出码和输出。按 L3 处理，**0 例**作为 `F:observation` 或验证依据。
