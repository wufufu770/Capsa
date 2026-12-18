# Security tests

Phase 0 probes the host and freezes the six Linux Strong dimensions. The probe records whether `bwrap`, seccomp, Landlock, cgroups v2, and a user namespace are present. It does not run the G1 cases, and `capabilities().level` stays `none` because this build does not enforce a sandbox.

Later tests in this directory cover path escape, hardened git, `read_set` isolation, the redaction oracle, `CAPSA.md` / `AGENTS.md` poisoning, and policy widening.
