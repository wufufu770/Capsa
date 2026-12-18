# Eval runners

Runners execute a frozen task set. They do not choose which set is formal.

Isolation rules:

- A runner takes an explicit fixture root. It must not fall back from `fixtures-bench/` to `fixtures-s0/`, or the reverse.
- S0 calibration (`s_d`, prompt hashes, failure notes) is written under the S0 output directory. Those files are not inputs to a bench run.
- A bench run records the model snapshot, endpoint, `temperature`, `seed`, thinking level, system-prompt hash, tool-definition hash, sandbox level, policy hash, and `quality_window`.
- The runner refuses to start a formal gate when the pre-registration document is missing, or when a fixture id exists in both trees.
- Three repeats of one task stay attached to that task id. Statistics use `N = number of tasks`.

Phase 0 does not ship a runner.
