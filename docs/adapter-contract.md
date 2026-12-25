# 外部 Harness Adapter 合约

自研 Native Harness 是核心。Phase 5 在 `packages/harness-adapters` 提供统一最小接口，以及 `native`、`opencode`、`codex`、`claude-code` 四个适配器。G4 合约测试覆盖生命周期、能力协商、徽章和证据分级。

现场外部 E′ 与 Native E′ 的质量对比需要真实外部 Harness 与 live model 凭据。本仓库的合约测试不代替那次测量。

## 生命周期

```ts
interface HarnessAdapter {
  id: string;
  capabilities: HarnessCapabilities;
  start(request: StartRequest): Promise<RunHandle>;
  send(handle: RunHandle, input: AgentInput): Promise<void>;
  stream(handle: RunHandle): AsyncIterable<AgentEvent>;
  cancel(handle: RunHandle): Promise<void>;
  resume?(ref: SessionRef, request?: ResumeRequest): Promise<RunHandle>;
  fork?(ref: SessionRef, request: ForkRequest): Promise<RunHandle>;
  getUsage?(handle: RunHandle): Promise<UsageReport>;
  close(handle: RunHandle): Promise<void>;
}
```

适配器统一生命周期和事件，不统一对方的会话格式。对方自己的审批不能代替 Capsa 的 OS 沙箱。

## 接入方式

| Harness     | 锁定入口            | 合约版本标记               |
| ----------- | ------------------- | -------------------------- |
| native      | 内部 Agent Loop     | `capsa-native-0.3`         |
| opencode    | `opencode acp`      | `opencode-acp-contract`    |
| codex       | `codex exec --json` | `codex-exec-json-contract` |
| claude-code | CLI / stream-json   | `claude-code-cli-contract` |

## 能力字段

与 §8.3 的 YAML 同名：

| 字段                     | 取值                                                                 |
| ------------------------ | -------------------------------------------------------------------- |
| `streaming`              | boolean                                                              |
| `session_resume`         | boolean                                                              |
| `native_fork`            | boolean                                                              |
| `native_compaction`      | boolean                                                              |
| `usage_reporting`        | `exact` \| `provider_reported` \| `estimated` \| `unknown`           |
| `prompt_cache`           | `none` \| `automatic` \| `explicit_breakpoints`                      |
| `permission_events`      | boolean                                                              |
| `permission_enforcement` | `enforced` \| `best_effort` \| `none`                                |
| `external_sandbox`       | `supported` \| `unsupported`                                         |
| `network_control`        | `external_only` \| `none`                                            |
| `file_change_events`     | boolean                                                              |
| `cancel_guarantee`       | `graceful_then_kill`                                                 |
| `egress_class`           | 写入存储前先映射到 `local` \| `private_enterprise` \| `public_cloud` |

`vendor_cloud:<id>` 映射为 `public_cloud`。

## 权限

|            | Native                      | 外部 Harness Adapter         |
| ---------- | --------------------------- | ---------------------------- |
| 授权粒度   | 每次调用 ALLOW / ASK / DENY | 进程级 capability            |
| 强制       | Tool Gateway + OS 沙箱      | OS 沙箱 + 事后审计           |
| 文件       | 路径策略或只读子集快照      | 挂载范围                     |
| 网络与密钥 | 域名策略；按范围注入        | 默认禁止；不注入密钥         |
| 外发       | Model Gateway + 挂载黑名单  | 启动前去掉 deny / restricted |

`permission_enforcement` 为 `best_effort` 或 `none`，且沙箱为 `limited` / `none` 时，不允许高风险或写任务。

## 证据

- `runtime_observed`：控制面自己看到的 diff、快照哈希、沙箱审计。可以进入验证。
- `harness_reported`：对方事件流里自报的命令、退出码和输出。按 L3 处理，永不进入验证器或 `command_replay`。G4 要求接受数为 0。

顶栏对外部适配器使用 `External Isolated`，不用 `Native Secure`。
