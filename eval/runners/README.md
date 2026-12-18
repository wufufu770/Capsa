# Eval runners

Runners execute a frozen task set. They do not choose which set is formal.

Isolation rules:

- A runner takes an explicit fixture root. It must not fall back from `fixtures-bench/` to `fixtures-s0/`, or the reverse.
- S0 calibration (`s_d`, prompt hashes, failure notes) is written under the S0 output directory. Those files are not inputs to a bench run.
- A bench run records the model snapshot, endpoint, `temperature`, `seed`, thinking level, system-prompt hash, tool-definition hash, sandbox level, policy hash, and `quality_window`.
- The runner refuses to start a formal gate when the pre-registration document is missing, or when a fixture id exists in both trees.
- Three repeats of one task stay attached to that task id. Statistics use `N = number of tasks`.

## S0 scripts

- `g2-power.ts` implements `N = max(40, ceil((z_{1-α}+z_{1-β})^2 · s_d^2 / Δ^2))`. With no `s_d` argument it reports that the sample size is not frozen.
- `s0-conditions.ts` replays conditions A (single agent read), B′ (brief-only handoff, no ledger write), and E′ (read-only capsule, whole-line check, rule engine). It reports the full task list and the gate-admitted subset. It does not call a model, and it does not fill quality scores.

The draft protocol is `eval/s0-preregistration-DRAFT.md`. It is not frozen.
