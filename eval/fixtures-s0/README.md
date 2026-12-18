# S0 development fixtures

`fixtures-s0/` is the development set used to exercise a mechanism and to measure the paired-difference standard deviation `s_d` before a formal gate.

It is physically separate from `eval/fixtures-bench/`. The two trees must use **zero overlapping repositories**. A result, prompt, or repository that has been seen while changing S0 code does not belong in the formal set.

Phase 0 contains no tasks. Do not copy a bench fixture here, and do not tune a later implementation against `fixtures-bench/`.
