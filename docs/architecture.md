# 架构

Capsa 是单进程控制面加沙箱子进程，不是一组微服务。Phase 0 冻结模块边界和状态形状，不把未实现的控制伪装成已经生效。

规范全文：[`Capsa-v1.1-工程规范.md`](Capsa-v1.1-工程规范.md)。

## 分层

```text
capsa 命令 / 交互式终端工作台
        │
Agent Core（循环、Provider、静态工具表、压缩）
        │
Gateway（Tool Gateway、Model Gateway）
        │
Security Kernel（Policy、审批、SandboxBackend、Secret Broker、审计）
        │
State（SQLite 12 表，单写者；单轨 CAS）
```

单 Agent 循环默认不注册 `delegate`。`packages/fork-join` 实现了只读 Fork–Join（闸门、Capsule、槽位、整行复核、规则引擎、独立 Stage B）；`FORK_JOIN.enabled` 仍为 `false`，调用方显式加载。`packages/harness-adapters` 提供 native 与外部适配器，外部路径徽章固定为 `External Isolated`。

## Phase 0 已经落地的部分

| 模块         | 位置                                                | 行为                                                                                                                                                     |
| ------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 类型与状态机 | `packages/shared-types`                             | `TrustClass`、`TaintLevel`、`EgressClass`、`IdempotencyClass`、`SecurityBadge`、`TaskStatus`；非法迁移抛出 `InvalidStateTransitionError`                 |
| 污点         | `packages/shared-types`，由 `packages/gateway` 调用 | 单调取最高污点；`local` / `private_enterprise` / `public_cloud` 三级上限；超出则 `TaintBlockedError`                                                     |
| 幂等分类     | `packages/shared-types`                             | `pure_read` 可重试；`locally_idempotent` 先核验本地；`externally_idempotent` 带远端键；`non_idempotent` 必须人工裁决                                     |
| 状态库       | `packages/state-store`                              | `migrations/0001_initial.sql` 即 §11.3 的可执行 DDL。升级前 `VACUUM INTO`，失败则用该备份覆盖数据库                                                      |
| CAS          | `packages/state-store`                              | `sha256/ab/<rest>`，临时文件、`fsync`、`rename`，再读回校验                                                                                              |
| 工作区锁     | `packages/state-store`                              | `realpath` + `(dev, ino)` 作为锁键，内核 `flock`。锁文件放在控制面目录，不放进工作区                                                                     |
| 沙箱         | `packages/security-kernel`                          | Linux 上用 bwrap、seccomp、Landlock 与 cgroup v2 执行。`level` 只有在活体探针通过时才是 `strong`，徽章才是 `Native Secure`；否则拒绝执行并标为 `Limited` |
| 命令         | `apps/cli`                                          | `--help`、`--version`，以及 `run` / `resume` / `undo` / `status` / `connect` 的注册                                                                      |
| 工作台入口   | `apps/terminal`                                     | 打印一行 `◤ capsa` 后退出，不改终端模式                                                                                                                  |
| 渲染边界     | `packages/terminal-ui/src/engine`                   | 业务代码只依赖内部接口。锁定 `@earendil-works/pi-tui@1.10.0`，备选 `ink` 8。Phase 0 不加载引擎                                                           |

## 状态机

`created` 只能进入 `running`（runtime）或 `cancelled`。`running` 可以进入审批、暂停、完成、取消、失败或 `quarantined`。`completed` / `cancelled` / `failed` 只在完整性失败时进入 `quarantined`。离开 `quarantined` 的 actor 只能是 `user`。同一迁移同时受应用层这张表和 `tasks.status` 的 `CHECK` 约束。

## 存储

权威配置仍在 `~/.config/capsa/`，不进 SQLite。凭据不进 SQLite。Phase 0 不创建该目录，也不读取 `configs/*.example.yaml`。

迁移文件名是 `0001_initial.sql`。规范正文里的示例名是 `0001_init.sql`，内容以本仓库这份 DDL 为准，与 §11.3 的脚本一致。

## 明确不做

Phase 1 会跑 §7.5 的六项沙箱用例。宿主缺少 bwrap、seccomp、Landlock 或 cgroup v2 时，这些用例按 fail-closed 记为失败，而不是假装通过。Keychain 与交互式工作台仍不在这一阶段。
