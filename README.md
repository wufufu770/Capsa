# Capsa

Context-First Secure Agent Harness. The command is `capsa`.

Phase 1 is the headless secure core. Phase 2 adds the interactive terminal workspace: plan mode, sessions, model and thinking controls, and `capsa connect`. Phase 3 adds trust-channel separation, the ledger, evidence pins, provenance, bounded compaction, `/context`, and hash-pinned `CAPSA.md` / `AGENTS.md` guidance. Phase 4 adds the read-only fork-join path and the wide sidebar (`Ctrl+B` at 120 columns or more).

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

After `pnpm build`, the command-line entry is `node apps/cli/dist/bin.js --help`. With no subcommand it opens the interactive terminal workspace. `run`, `resume`, `undo`, and `status` stay headless. `connect` stores provider credentials.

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
packages/fork-join        read-only fork-join (gate, capsule, slots, handoff)
packages/harness-adapters adapter boundary (no external adapter yet)
configs/                  example policy, models, mcp, and ui files
docs/                     architecture, security, terminal, adapters, ADRs
eval/                     physically separated S0 and hold-out trees
tests/                    unit, migration, security, concurrency, terminal
```

## Phase 1 boundary

Implemented and tested:

- layered policy load (project config can only tighten)
- approval grants and hash-chained audit verification
- Tool Gateway two-phase `pending_exec` recovery for all four idempotency classes
- Model Gateway streaming clients, secret redaction, taint ceilings, budgets, and retry
- Linux Strong sandbox (`bwrap`, seccomp, Landlock, cgroup v2) with an honest capability probe
- hardened git wrappers and checkpoint undo
- `capsa run`, `resume`, `undo`, and `status`

`capabilities().level` is `strong` and the badge is `Native Secure` only when the live enforcement probe passes. Otherwise the backend refuses to run a command. The workspace shows that badge and does not make policy decisions.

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

## Workspace

`capsa` with no subcommand opens the interactive terminal workspace. `capsa connect` writes provider credentials to the OS keychain when it is available, or to `~/.config/capsa/credentials.enc` (mode `0600`, AES-256-GCM). Secret values are not printed.
