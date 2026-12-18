# Capsa

Context-First Secure Agent Harness. The command is `capsa`.

This repository is the **Phase 0 engineering skeleton**: frozen contracts, the executable 12-table SQLite schema, and package boundaries. It does not enforce a sandbox, call a model, or open an interactive terminal workspace.

The normative document is [`docs/Capsa-v1.1-工程规范.md`](docs/Capsa-v1.1-工程规范.md) (v1.1-spec, 2026-12-18).

## Requirements

- Node.js `>= 22.19`
- pnpm `10.33.4` (see `packageManager`)

## Scripts

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm lint
```

After `pnpm build`, the command-line entry is `node apps/cli/dist/bin.js --help`. `run`, `resume`, `undo`, `status`, and `connect` are registered and exit `3` until Phase 1.

## Layout

```text
apps/cli                  capsa command
apps/terminal             interactive terminal workspace entry
packages/shared-types     unions, errors, state machine, taint, contracts
packages/state-store      SQLite migrations, CAS, flock
packages/security-kernel  host probe and Linux Strong matrix scaffold
packages/gateway          egress check and recovery classification
packages/agent-core       loop boundary
packages/interactive      instruction-file boundary
packages/terminal-ui      tokens and rendering-engine adapter interface
packages/fork-join        delegation boundary (unwired)
packages/harness-adapters adapter boundary (no external adapter yet)
configs/                  example policy, models, mcp, and ui files
docs/                     architecture, security, terminal, adapters, ADRs
eval/                     physically separated S0 and hold-out trees
tests/                    unit, migration, security, concurrency, terminal
```

## Phase 0 boundary

Implemented and tested:

- `TaskStateMachine` transition table
- monotonic taint inheritance and egress ceilings
- four-class idempotency recovery actions
- `0001_initial.sql` (`PRAGMA user_version = 1`) with `VACUUM INTO` backup and failure rollback
- single-track CAS (`sha256/ab/…`) and a kernel `flock` workspace lock
- an honest sandbox probe: `capabilities().level` is `none` because enforcement is not implemented

Not implemented: Tool Gateway execution, Model Gateway network calls, Linux Strong enforcement, policy loading, credential storage, and the interactive workspace. Packages that only reserve a boundary throw, or return an empty registration, instead of a stub that looks like a control.

## Names

| Item               | Value                                   |
| ------------------ | --------------------------------------- |
| Config directory   | `~/.config/capsa/` (`0700`)             |
| Project policy     | `.capsa/policy.yaml` (may only tighten) |
| Instruction file   | `CAPSA.md`, compatible with `AGENTS.md` |
| Git refs           | `refs/capsa/`                           |
| Environment prefix | `CAPSA_*`                               |
| Accent             | Dark `#4FB3A9`, Light `#1F7A72`         |
| Mark               | `◤`                                     |

Packages in this repository set `private: true` and are not published to npm.

## Next phase

Phase 1 is the headless security core: one agent loop, both gateways, the Linux Strong sandbox against the six frozen dimensions, policy layering, the workspace lock wired to real tasks, and `capsa run` / `resume` / `undo` / `status`. That sandbox run needs Bubblewrap (`bwrap`) plus the primitives the probe already reports.
