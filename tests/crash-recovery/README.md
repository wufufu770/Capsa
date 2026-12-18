# Crash recovery

The four recovery actions are pure functions and are covered from `tests/unit/idempotency.test.ts`.

This directory is reserved for the Phase 1 process-kill test: commit `pending_exec`, stop the control plane before the sandbox returns, then `capsa resume`. `non_idempotent` must become `unknown_outcome` with no automatic retry. Phase 0 does not run that process.
