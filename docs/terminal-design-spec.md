# 交互式终端工作台

工作台是可选入口。安全判断不在界面进程里做。Phase 0 只冻结视觉 token 和渲染引擎的适配接口，不绘制视图。

## 底线

- 默认单栏对话，组件之间留一行空白。正文软限制约 96–104 列。
- 品牌标记只有 `◤`。状态符号只用 `▸ ▾ ✓ ✕ ● ◆ ○`。
- 不使用四面双线框，也不在窄屏放多栏。
- 宽屏是 120 列及以上，侧栏可关。
- `F:observation` 用 `[OBS · VERIFIED]`，`F:assertion` 用 `[ASSERT · ACCEPTED]`。两者不共用 `VERIFIED`。
- 顶栏徽章只有 `Native Secure`、`External Isolated`、`Limited`。Phase 0 的探针徽章是 `Limited`。
- 界面不持有 Policy、脱敏或放行逻辑。退出、未捕获异常和 `SIGTERM` 时要恢复终端。Phase 0 的入口不切换终端模式，所以恢复是空操作。

## Design Tokens

`NO_COLOR` 只要被设置（包括空字符串）就不用色彩转义。`CAPSA_THEME` 或 `~/.config/capsa/ui.yaml` 的 `theme` 取 `auto | dark | light`。`auto` 在引擎接入前没有 OSC 11 探测，暂时落成 dark，并标明来源是 `auto-default`。

| Token            | Dark            | Light           | `NO_COLOR`    |
| ---------------- | --------------- | --------------- | ------------- |
| `fg.primary`     | `#E6EDF3` / 254 | `#1F2328` / 235 | 默认前景色    |
| `fg.secondary`   | `#8B949E` / 245 | `#57606A` / 241 | 普通文本      |
| `fg.muted`       | `#484F58` / 239 | `#9CA3AF` / 247 | Dim / 细线    |
| `accent.brand`   | `#4FB3A9` / 73  | `#1F7A72` / 30  | Bold + 反显   |
| `accent.plan`    | `#A371F7` / 141 | `#8250DF` / 98  | `[PLAN]` 粗体 |
| `sem.ok`         | `#3FB950` / 71  | `#1A7F37` / 28  | `✓` / `+`     |
| `sem.warn`       | `#D29922` / 178 | `#9A6700` / 136 | `◆` / `!`     |
| `sem.orange`     | `#DB6D28` / 166 | `#BC4C00` / 130 | `[!]`         |
| `sem.danger`     | `#F85149` / 203 | `#CF222E` / 160 | `✕` / `-`     |
| `surface.subtle` | `#161B22` / 234 | `#F6F8FA` / 255 | 左侧 `│`      |

机器可读的同一张表在 `packages/terminal-ui` 的 `DESIGN_TOKENS`，示例配置在 `configs/ui.example.yaml`。

## 四个视图

线框以规范 §10.4 为准，这里只记布局职责，避免和规范抄出两份会漂移的图。

- 视图 A：80–119 列的单栏对话。顶栏一行 `◤ capsa · 项目 (分支)`。思考和成功的只读工具默认一行。
- 视图 B：内联审批卡，只有左侧细线，没有全屏弹窗。按键 `[a][s][d][r][v]`，`[r]` 在原地填写拒绝理由。
- 视图 C：不少于 120 列时的右侧栏，`Ctrl+B` 开关。内容是 Branch、Slot、Ledger、Todo。
- 视图 D：`/context`、`/sessions`、`Ctrl+K` 的轻量浮层。

## 渲染引擎

主选 `@earendil-works/pi-tui@1.10.0`（MIT）。备选 `ink` 8。两者都只能从 `packages/terminal-ui/src/engine/` 进来。业务组件依赖 `TerminalEngine`：`start`、`stop`、`requestRender`。`stop` 必须能在 `finally` 里调用。

`UnboundTerminalEngine` 仍表示未绑定的入口。Phase 2 的 `PiTerminalEngine` 在 `packages/terminal-ui/src/engine/` 里接入锁定版本的渲染引擎。退出、`SIGINT`、`SIGTERM` 和未捕获异常都会恢复光标、粘贴模式和原始模式。

响应式快照覆盖 79 / 100 / 140 列，`NO_COLOR` 不输出色彩转义，粘贴归入 L3。
