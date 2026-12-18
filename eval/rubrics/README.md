# Blind rubrics

Rubrics score the formal hold-out. A reviewer sees the task and the answer, not which arm produced it and not the mechanism's internal trace.

Rules that keep the hold-out intact:

- Do not paste a `fixtures-bench/` solution, diff, or model transcript into a rubric while the rubric is being written.
- Two people score the 0–100 quality item. A model does not score itself.
- Automatic checks (checkpoint rate, factual accuracy, evidence-quote correctness) are defined before the formal run and are not edited after scores are visible.
- S0 may reveal that a rubric item is ambiguous. Fix it on the S0 set, then freeze it in the pre-registration document before opening `fixtures-bench/`.

Phase 0 has no rubric items yet.
