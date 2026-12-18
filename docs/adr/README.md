# ADR-001 – ADR-014

Phase 0 冻结下列决策。假设 H-1 至 H-D 不在这张表里，它们留在规范 §15.3，等对应的门再决定。

| ADR                   | 决策                                               |
| --------------------- | -------------------------------------------------- |
| [ADR-001](ADR-001.md) | OS 沙箱是强制层，Policy 是体验层                   |
| [ADR-002](ADR-002.md) | 工具与模型调用只经过双 Gateway                     |
| [ADR-003](ADR-003.md) | 五类信任；F 不是指令；Stage B 不写 D               |
| [ADR-004](ADR-004.md) | 单一 SQLite 12 表 + 单轨 CAS，不做 Event Sourcing  |
| [ADR-005](ADR-005.md) | 只读分支无通用进程，验证与 git 复用 SandboxBackend |
| [ADR-006](ADR-006.md) | 权威配置在 `~/.config/capsa/`，项目配置只能收紧    |
| [ADR-007](ADR-007.md) | 分支结果只以 Handoff 返回；rewind 与 undo 分开     |
| [ADR-008](ADR-008.md) | 禁止递归委派；槽位与派生预算分开计数               |
| [ADR-009](ADR-009.md) | 单轨脱敏快照；命中脱敏行则 `unverifiable`          |
| [ADR-010](ADR-010.md) | 外部 Harness Adapter 只有进程级 capability         |
| [ADR-011](ADR-011.md) | 工具面在任务开始时固定，保护 Prompt Cache          |
| [ADR-012](ADR-012.md) | 克制的终端工作台，引擎放在薄适配层后               |
| [ADR-013](ADR-013.md) | 污点单调继承，越级外发硬阻断                       |
| [ADR-014](ADR-014.md) | 四类工具幂等；`non_idempotent` 不自动重试          |
