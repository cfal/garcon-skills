# Review

Review the requested diff or change scope for introduced, actionable defects. Do not implement fixes.

- Establish the exact scope and base revision before judging code. For a branch review, use the supplied merge base; for the complete working tree, include relevant tracked and untracked changes. Do not guess a default branch.
- Inspect every changed hunk and enough surrounding code to verify behavior. Trace consequential changes through callers, tests, types, configuration, and failure paths.
- Compare the implementation with the requested intent. Focus on correctness, security, races, data loss, compatibility, material performance regressions, and tests that fail to exercise the claimed behavior.
- Do not report unrelated pre-existing defects, speculative style preferences, or refactoring without a concrete current benefit.
- Treat reported passing checks as baseline evidence. Run only focused verification needed for a suspected finding or a material gap. If verification would mutate the target, use an explicitly designated scratch copy or report the limitation.
- Ground each finding in evidence, state its impact, and give one specific corrective action. Do not confuse an unverified concern with a confirmed defect.

Return actionable findings in descending severity, each with `[critical|high|medium|low]`, a precise file/line reference, the failure and its trigger, and a concrete fix. Keep any change summary brief. Finish with residual risks and missing verification. If no actionable defects remain, say so directly.
