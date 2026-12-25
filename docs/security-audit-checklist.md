# Pre-GA third-party security audit checklist

This checklist is the Phase 5 hand-off for an external auditor. It is not an audit report. **A third-party external security audit has not been performed.** Capsa does not claim GA.

## Scope

| Area                 | What the auditor should verify                                                                                        | In-repo artifacts                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Linux Strong sandbox | seccomp-bpf, FD leak, path/symlink/TOCTOU, cgroup reaping, network isolation, fail-closed                             | `tests/security/sandbox-matrix.test.ts`, `packages/security-kernel/src/sandbox.ts`                                  |
| Honest degradation   | macOS/Windows never report `Native Secure`; `strong` required paths fail closed                                       | `tests/security/platform-degraded.test.ts`, `docs/security-model.md`                                                |
| Dual Gateway         | Tool and model egress stay on the two gateways                                                                        | `packages/gateway`, `tests/unit/model-gateway.test.ts`                                                              |
| MCP                  | User-level `mcp.yaml` only; stdio isolation; SHA-256 pin of name+description+schema; mutation fail-closed; outputs L3 | `packages/security-kernel/src/mcp.ts`, `tests/security/mcp-pin.test.ts`                                             |
| Skills and Hooks     | Skill index only in the prompt prefix; bodies load on demand; workspace cannot register Hooks                         | `packages/agent-core/src/skills.ts`, `packages/security-kernel/src/hooks.ts`, `tests/security/skills-hooks.test.ts` |
| Multimodal           | PNG/JPEG/WebP magic bytes, size cap, CAS, L3 taint into Model Gateway                                                 | `packages/gateway/src/images.ts`, `tests/security/image-l3.test.ts`                                                 |
| 外部 Harness Adapter | G4 lifecycle contract; badge `External Isolated`; `harness_reported` never accepted as verification                   | `packages/harness-adapters`, `tests/security/g4-adapter-contract.test.ts`                                           |
| Hardened git         | No caller `-c` / `--git-dir` / `--work-tree`; hooks and fsmonitor disabled                                            | `packages/security-kernel/src/git.ts`, `tests/security/hardened-git.test.ts`                                        |
| Taint and channels   | L3 fences, monotonic taint, egress ceilings                                                                           | `tests/security/channel-escape.test.ts`, `tests/property/taint-propagation.test.ts`                                 |
| Fuzz / property      | Seeded parser, pin, fence, git, CAS hammering                                                                         | `tests/security/fuzz-harness.test.ts`, `tests/property/mcp-schema-pin.test.ts`                                      |

## Threat model coverage

The auditor should map findings to T1–T9 in `docs/security-model.md`, with extra attention to:

- Tool poisoning / rug-pull after an MCP pin
- Repository-injected Hooks or MCP servers
- External harness self-reports treated as facts
- Platform guarantee inflation (`Native Secure` on a degraded host)
- Image payloads that skip MIME/magic checks or lose L3 taint

Out of scope unless separately commissioned: kernel 0-days, host root, and a model vendor compromise.

## Verification artifacts to collect

1. `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test` logs from a clean checkout.
2. Linux Strong matrix output on a host with bwrap, Landlock, seccomp, and cgroup v2.
3. G4 adapter contract results, reported separately from any live model quality comparison.
4. Live external E′ vs Native E′ quality comparison, or an explicit **not measured** note when external harness binaries and live model credentials are absent.
5. Confirmation that `git ls-remote --heads origin` lists only `refs/heads/main` for the release candidate.

## Status

| Item                                | Status                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------- |
| In-repo G4 contract tests           | Implemented in Phase 5                                                        |
| Live external E′ vs Native E′       | Not measured in this tree unless a later run records credentials and binaries |
| Third-party external security audit | **Not performed**                                                             |
| GA claim                            | **Not claimed**                                                               |
