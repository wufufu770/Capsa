# S0 / G2 pre-registration

**Status: DRAFT. NOT FROZEN.**

This document is a draft of the §14.1 pre-registration. It is not a frozen protocol. Do not treat any sample size, `s_d`, or quality delta in this file as a measured result. G2 must not start from this draft.

## Hypotheses

- H-1. A read-only capsule built from the brief, ledger, and fresh facts can carry a subtask.
- H-2. Whole-line observation auto-accept lowers the share of claims that reach Stage B.
- H-3. Condition E′ differs from the fair brief-only control B′ on quality or full-chain cost. This hypothesis is not accepted or rejected here.

## Outcomes

- Primary: paired difference of 0–100 quality scores, E′ minus A, on the task as the independent unit.
- Secondary: paired difference E′ minus B′; binary success rate; full-chain cost; wall-clock latency.
- Non-inferiority margin for the primary score: Δ = 5.
- Auxiliary success-rate margin: −10 percentage points, tightened to −5 points only if a later pre-registration freezes N ≥ 100.

## Power

The G2 sample size is

`N = max(40, ceil((z_{1-α} + z_{1-β})^2 · s_d^2 / Δ^2))`

with α = 0.05 (`z = 1.645`), power 0.80 (`z = 0.842`), and Δ = 5.

`s_d` is **not measured**. No model provider was called for this draft. N is **not frozen**.

The spec's arithmetic examples (`s_d = 12` → N = 40, `s_d = 18` → N = 81) are illustrations of the formula. They are not measurements from `eval/fixtures-s0/`.

The script is `eval/runners/g2-power.ts`. With no argument it prints that `s_d` is not measured.

## Sample and exclusion

- Development fixtures live only in `eval/fixtures-s0/`.
- `eval/fixtures-bench/` is the hold-out. It is not an input to this draft.
- The two trees must share zero repositories and zero task ids.
- Repeats at temperature 0 stay attached to the task. N counts tasks, not repeats.
- Public repositories, if any are added later, are reported as their own group.

## Stop rule

This draft does not authorize a formal stop. A later frozen protocol may stop early if the gate-admitted subset is too small to estimate `s_d`, or if a pre-registered futility bound is crossed. That rule is not active.

## What this draft does not claim

- It does not claim G0, G2, or G3.
- It does not claim a control-plane token share, a quality confidence interval, or a frozen N.
