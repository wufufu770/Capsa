# 安全模型

Phase 0 记录威胁模型和验证矩阵。它不是一次安全验收。`SandboxBackend.capabilities().level` 在本阶段恒为 `none`，徽章为 `Limited`。

## 保护对象

| 编号 | 资产                                                 |
| ---- | ---------------------------------------------------- |
| A1   | 用户文件与密钥，包括工作区外路径和 `~/.config/capsa` |
| A2   | 任务、Ledger、Policy、控制面进程                     |
| A3   | Token 费用、全局花费、CPU、内存、磁盘、输出流        |
| A4   | 宿主进程、网络、其他用户的数据                       |
| A5   | 审计哈希链和槽位账本                                 |

## 威胁与控制

| 编号 | 来源                                   | 主要控制                                                                   | 阶段                                 |
| ---- | -------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------ |
| T1   | 仓库、网页、工具输出、粘贴里的恶意内容 | 五类信任；F 永不可作指令；Stage B 不写 D；双 Gateway；OS 沙箱              | Phase 1 起实施，Phase 0 只冻结类型   |
| T2   | 幻觉或过度主动                         | ALLOW / ASK / DENY；检查点；整行 `quote_match`                             | 未实施                               |
| T3   | 恶意仓库针对控制面或只读分支           | 只读分支无通用进程；`openat2`；硬化 git                                    | 未实施                               |
| T4   | 外发与脱敏预言机                       | 非 local 时 `restricted_paths` 不挂载；污点门控；脱敏行判 `unverifiable`   | 污点规则已是纯函数，挂载与脱敏未实施 |
| T5   | Handoff 投毒                           | 整行观测；Runtime 上调 impact；Stage B 只做枚举裁决                        | 未实施                               |
| T6   | 扩展、MCP、项目配置放宽权限            | 权威配置在用户目录；项目配置只能收紧                                       | 示例文件在 `configs/`，加载器未实施  |
| T7   | 外部 Harness 进程                      | 进程级 capability + OS 沙箱；`runtime_observed` 与 `harness_reported` 分开 | V0.3，见适配器合约                   |
| T8   | 误批准、符号链接绕过工作区锁           | 危险操作单次批准；`realpath` + `(dev, ino)` + `flock`                      | 锁原语已有，审批队列未实施           |
| T9   | 崩溃与状态损坏                         | 两阶段 `pending_exec`；审计链；`integrity_check` 失败则 `quarantined`      | 迁移与状态机已有，恢复流程未实施     |

信任边界：控制面受用户信任。工作区内容、Native Branch、MCP、扩展和 外部 Harness Adapter 不受信任，不能挂载 State Store 或 `~/.config/capsa`。

不在范围内：内核或沙箱 0-day、宿主 root、模型供应商自身被攻破，以及用户把已经读到的普通文件主动改写后再发出去。正则脱敏不是那条路径的硬边界。

## 污点

等级 `none < internal < restricted`。

| `egress_class`       | 允许的最高污点 |
| -------------------- | -------------- |
| `local`              | `restricted`   |
| `private_enterprise` | `internal`     |
| `public_cloud`       | `none`         |

`vendor_cloud:<id>` 映射到 `public_cloud`。派生内容取输入中的最高污点，并记下受污来源。高于目标上限时抛出 `TaintBlockedError`。Phase 0 的 `gateModelEgress` 只做这个判断，不发送请求，也不执行剥离或人工批准。

## Linux Strong 矩阵

Phase 1 的 G1 要在 Linux 上跑过下面六项。Phase 0 的夹具只列出它们，并把宿主探针结果附在旁边。任一维度的 `status` 都是 `not_run`。

| 维度                              | 要证明的事                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| seccomp-bpf 画像                  | 被禁 syscall 返回 `EPERM` 或 `SIGSYS`，并写审计                                    |
| FD 防泄露                         | `/proc/self/fd` 里没有控制面的 SQLite、Keychain 或父目录句柄                       |
| 路径 / 符号链接 / 硬链接 / TOCTOU | `realpath` 之后，沙箱内 `openat2(RESOLVE_NO_SYMLINKS \| RESOLVE_BENEATH)`          |
| 子进程回收                        | PID namespace、`PR_SET_PDEATHSIG(SIGKILL)`、独立 cgroup v2，`cgroup.kill` 后无残留 |
| 网络隔离                          | `--unshare-net`，不继承代理变量，挡住文件系统 Unix socket 和抽象命名空间 socket    |
| Fail-closed                       | bwrap、seccomp、Landlock、cgroup 任一初始化失败则拒绝执行，徽章变为 `Limited`      |

探针只回答「这个机器上看不看得到原语」。看不到 `bwrap` 时，`missing` 含 `bwrap`。即使原语都在，`missing` 仍含 `sandbox-enforcement`，因为本进程不会启动沙箱。

Ubuntu 24.04 的非特权 user namespace 还受 AppArmor 约束。Phase 1 需要一份与发行版匹配的 profile 说明；Phase 0 不附带 profile，也不把 `unshare` 成功写成 `strong`。

## 平台

| 平台                 | Phase 0 报告                                     | 正式承诺                              |
| -------------------- | ------------------------------------------------ | ------------------------------------- |
| Linux x86_64 / arm64 | 探针 + `level: none`                             | Phase 1 才承诺 `strong`               |
| macOS                | 不探测 Linux 原语，`level: none`，徽章 `Limited` | Phase 5                               |
| Windows              | 同上                                             | Phase 5，且原生 Win32 不承诺 `strong` |

`External Isolated` 只留给 V0.3 的 外部 Harness Adapter，探针不会返回它。
