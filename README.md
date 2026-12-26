# Capsa

Capsa 是一个纯 TUI 的安全 Agent Harness，在终端中运行，面向需要可控执行边界的编码与安全评估任务。

2.0.1 只提供 TUI 入口，没有 Web、桌面或 Headless 入口；`--headless` 与 `--line` 会被拒绝并以非零状态退出。

## 特性

- **本地隔离与沙箱**：工具执行受工作区边界和沙箱约束，平台能力不足时明确降级而不是静默放行。
- **污点分级与策略门禁**：上下文按 L0–L3 信任等级区分，用户指令与外部内容（粘贴、文件、工具输出等）分开处理；策略只能收紧，敏感操作需要审批。
- **主从 3-Agent 协作**：1 个 Main 与最多 2 个 Branch 并行工作，Branch 只读运行并返回带证据的交接结果。
- **Steering 与确定性 Compaction**：运行中可插入引导指令；上下文压缩保留目标、约束、决策与证据引用，压缩结果经过完整性校验。
- **TUI 图片输入**：支持在终端中附加图片，图片以内容寻址方式存储。
- **Session Tree**：通过 `/tree` 查看、切换、归档和恢复会话分支。
- **内置技能**：随程序附带 `loop-thinking` 与 `pentest-reminder`。

## 安装

要求 Node.js `>= 22.19`。

### 使用 Release 包

从 [Releases](https://github.com/wufufu770/Capsa/releases) 下载 `capsa-2.0.1-tui.zip`：

```sh
unzip capsa-2.0.1-tui.zip
cd capsa-2.0.1
node dist/capsa.js -w /path/to/workspace
```

### 从源码构建

```sh
git clone https://github.com/wufufu770/Capsa.git
cd Capsa
npm ci
npm run build
node dist/capsa.js -w /path/to/workspace
```

### 启动选项

| 选项 | 说明 |
| --- | --- |
| `-w`, `--workspace <dir>` | 指定工作区目录 |
| `--plan` | 以计划模式启动，只读规划 |
| `--alt` | 使用备用屏幕 |
| `--skip` | 跳过审批（请谨慎使用） |

## 模型配置

模型在 `~/.config/capsa/models.yaml` 中配置。该目录权限为 `0700`，也存放 `policy.yaml`、`mcp.yaml` 等用户级配置。

本地 Ollama 示例：

```yaml
providers:
  - id: local_ollama
    api: ollama
    base_url: http://127.0.0.1:11434/v1

models:
  - id: qwen2.5-1.5b
    provider: local_ollama
    egress_class: local
    context_limit: 32768

routing:
  main: qwen2.5-1.5b
  branch: qwen2.5-1.5b
  compaction: qwen2.5-1.5b
```

云端或兼容 OpenAI 接口的服务可以在 provider 中设置 `api: openai`、`base_url`，并用 `api_key_env` 指定保存密钥的环境变量名。也可以在 TUI 中使用 `/connect` 配置服务商。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `/help` | 查看命令与快捷键 |
| `/model` | 切换模型 |
| `/tree` | 管理会话树 |
| `/sessions`, `/resume` | 查看与恢复会话 |
| `/fork`, `/clone` | 创建会话分支 |
| `/compact` | 压缩当前上下文 |
| `/context`, `/status`, `/cost` | 查看上下文、运行状态与用量 |
| `/agents` | 查看 Agent 状态 |
| `/plan` | 切换计划模式 |
| `/skill` | 加载技能 |
| `/connect` | 配置模型服务商 |
| `/diff`, `/undo`, `/rewind` | 查看改动与回退 |
| `/export` | 导出会话 |
| `/exit`, `/quit` | 退出 |

完整列表见 TUI 内的 `/help`。

## 常用快捷键

| 按键 | 说明 |
| --- | --- |
| `Shift+Tab` | 切换计划 / 执行模式 |
| `Ctrl+K` | 命令面板 |
| `Ctrl+B` | 侧栏 |
| `Ctrl+O` | 折叠思考与工具输出 |
| `Ctrl+T` | 切换思考深度 |
| `Esc` | 引导（Steering）或关闭面板 |
| `Ctrl+C` | 取消当前任务 |
| `Ctrl+D` | 退出 |
| `@` | 引用文件 |
| `!` | 执行 Shell 命令 |

审批卡片：`a` 允许，`s` 允许 30 分钟，`d` 拒绝，`r` 拒绝并说明原因，`v` 查看完整差异。

## 开发

```sh
npm run typecheck
npm run build
npm test
```

## 许可证

MIT
