# Quorum Council proposal for peer review

> Historical Council proposal. For the shipped workflow, see the [review guide](reviews.md) and [Council limits](council.md#costs-and-recovery).

**Decision under review · 24 December 2026**

Can an independent Gemini critique catch consequential mistakes that survive a Codex and Claude review, at an acceptable cost in calls and waiting time? Start in the working Duet app. Quorum is a working name. Defer renaming, desktop packaging, Android, networking and parallel scheduling. Preserve existing projects, the two-provider modes, High defaults, explicit Extra High and older records.

## A user’s first Council review

1. Offer Council as a deliberate option with Deep review. Keep it off by default. Let the user see what additional material Google would receive, the exact available Gemini model and effort, prospective extra calls, and subscription readiness. No hidden substitution or automatic upgrade. No provider prompts during setup. A normal Duet review must still work without Google.
2. Codex and Claude draft independently, challenge one another, and review the same synthesis as today. Only a current, jointly approved document satisfying all required conditions is eligible. If they cannot agree, show their result and explain why Council did not proceed. Never send an obsolete answer after a clarification.
3. Invite the official Antigravity agent to critique that document once as a fresh, read-only specialist. Send only the approved scope of the redacted brief, evidence, clarifications, requirements and answer. Exclude identities, votes and private debate from the envelope. Explicitly handle identifying content inside source text and previous answers without promising anonymity. Ask for reproducible material issues with evidence IDs, severity, consequences and a proposed correction. A clean verdict is valid. Treat all responses and evidence as untrusted data.
4. On a clean critique, finish. On material findings, have both primary reviewers independently address each, using stable IDs and reasons. Resolve agreements in a single combined response. Each finding must be accepted, rejected with reasons or explicitly unresolved. If the answer changes, both must re-review the new revision before it can carry their approval. Submit the response and exact agreed document to Gemini for a single final check, including reasoned rejections even when the text is unchanged. A genuine unresolved disagreement belongs in the result. Avoid a loop. No Gemini veto, majority vote, or carryover of old approvals.
5. Expose primary agreement, requirements and critic status separately. The reader should see each finding, both responses and what changed, including on export, copy and historical views. Show skipped, pending, incomplete and dissenting outcomes truthfully. Never erase the last reviewed document on cancellation, errors, exhausted quota or a missing critic.

## Proposed engineering approach

- Keep the existing two primary roles and planning profiles intact. Introduce an optional, versioned Council configuration and a distinct critic role at the planning boundary. Evaluate integrated stages versus a linked follow-up. Avoid changing worker counts, adviser privileges or execution permissions for historical tasks.
- Protect every external call with scoped authorization, a durable pre-launch charge, combined and per-participant limits, the existing deadline, cancellation and bounded response validation. Account for malformed output and uncertain delivery. No silent replay of an interrupted call. At most two Gemini attempts total, including retries. Reserve enough capacity to finish the primary review before spending optional budget. Derive concrete call counts and stop behavior.
- Bind every result to its run, evidence snapshot, answer revision and clarification version. Persist state using existing event and local export patterns. Verify replay after restart and continuity of older projects. Avoid duplicate costs when a process dies between response and persistence. Keep UI responsive and navigable on narrow screens and by keyboard.
- Use an injectable Antigravity client and controlled fixtures. First verify the official CLI, auth route, personal plan, quota, overages off, model availability, tool isolation and response format without starting a model. Use a supported agent invocation in a clean workspace. Do not reuse Google tokens, use a raw inference proxy, API keys, Cloud billing or a paid fallback. Never change account settings. If a prerequisite cannot be verified, explain the exact gap and leave real dispatch disabled. Deliver useful tested offline functionality and propose the narrowest user-controlled alternative for review. No automatic disclosure to another provider.
- Start with adversarial tests. Cover agreement, objections, opposing responses, stale context, rejected packets, invalid references, unavailable quota, cancellation and crash recovery. Exercise the real UI with deterministic ports. Compare the existing pair against Council on the same frozen answers with hidden seeded defects and clean controls. Track confirmed novel catches, false alarms, time and incremental calls. Separate fixture correctness from measured model quality. No live benchmark without authorization.

## Source notes for reviewers

The following are planning inputs verified against Google's documentation, not evidence of the user's account or installed CLI capabilities. Recheck at implementation time.

- [Google Antigravity FAQ](https://antigravity.google/docs/faq/) permits invoking the unchanged agent as a subagent via supported interfaces. Direct extraction of entitlements, bypassing the runtime, operating a raw model proxy or sharing credentials is out of scope.
- [Headless mode](https://antigravity.google/docs/cli/headless/) documents headless prompts, streamed input, output formats, model selection and permission behavior. A model example is gemini-4-neon-xhigh. Choose from the local catalog. Permission prompts can be declined with exit code zero. A prompt asking for no tools is insufficient.
- [Plans](https://antigravity.google/docs/plans/) and [credits](https://antigravity.google/docs/cli/credits/) describe subscription allowances, usage reporting and configurable credit fallback. Never infer an allowance-only route just because a person has a Google subscription.
- Local observation before review: Antigravity.app 2.40.0 exists. The agy command was absent from the current shell path. Google plan, CLI version, overage status, available models and effective isolation have not yet been proven.

## Questions for Codex and Claude

Challenge the proposed topology and call budget. Identify the simplest safe, useful first release, including what works when verified live automation is unavailable. Specify exact termination rules, a reproducible recovery case and evidence needed to admit real traffic. Propose an implementation sequence with concrete code boundaries and acceptance tests. Keep separate what can be tested locally today and what requires a user's credentials or a live provider.
