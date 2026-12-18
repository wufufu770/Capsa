# Formal hold-out fixtures

`fixtures-bench/` is the formal set for G2, G3, and P6.

Hold-out rules:

- Repositories here must not appear in `eval/fixtures-s0/`. Overlap is zero, not "mostly different".
- People changing the mechanism under test do not add, delete, or edit tasks in this tree after seeing a formal score.
- G2 draws at least 40 read-only tasks from this tree, with at least 20% containing distractors.
- Reports cover the full task set (ITT) and the gate-admitted subset. Dropped tasks stay in the ITT count.
- Public repositories are labeled and reported as their own group. Prefer private, synthetic, or post-cutoff repositories.
- Repeating a task three times at `temperature = 0` measures variance. The independent unit is the task, so three repeats are not `3N` samples.

The sample size is not frozen at 40. After S0 measures `s_d`, G2 uses:

`N = max(40, ceil((z_{1-α} + z_{1-β})² · s_d² / Δ²))`

with `α = 0.05`, power `0.80`, and `Δ = 5` on the 0–100 quality score, unless a pre-registration document freezes a different value before the run.

Phase 0 contains no tasks.
