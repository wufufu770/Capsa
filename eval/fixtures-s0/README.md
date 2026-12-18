# S0 development fixtures

`fixtures-s0/` is the development set used to exercise the read-only fork-join mechanism. It is not a formal quality set.

It is physically separate from `eval/fixtures-bench/`. The two trees must use **zero overlapping repositories**. A result, prompt, or repository that has been seen while changing S0 code does not belong in the formal set.

Tasks in `tasks/` are synthetic. They are not copies of the hold-out tree. `userIntent: false` on `s0-small-note` is the gate-denied case used for the intention-to-treat count.

Quality scores are not stored here. `eval/runners/s0-conditions.ts` replays conditions A, B′, and E′ without calling a model. Model-dependent fields stay unmeasured until a real provider run is pre-registered.
