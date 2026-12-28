# Council implementation plan

> Historical Council implementation plan. For the shipped workflow, see the [review guide](reviews.md) and [Council limits](council.md#costs-and-recovery).

**Product decision · 24 December 2026**

Add a voluntary Gemini Neon critique to a finished Codex and Claude Deep review. The two primary reviewers keep responsibility for the answer. Gemini tests their reasoning independently and checks what they did with its findings. The original review remains usable throughout, even if the user cancels or Google is unavailable.

Build this in the existing Duet product. Quorum is the working name. The first milestone is a complete manual round trip through Antigravity. The second adds guarded automation using the same review flow. Both belong to this implementation. Keep live Google calls off until the checks below are satisfied.

## Review record

- The [original proposal](council-proposal.md) is the input to the review. This decision supersedes its tentative details.
- The design review covered independent proposals, cross-review, synthesis and approval of one revision. The current workflow is described in [Council](council.md).
- The implementation details below incorporate the reviewers' conclusions plus my checks of the local Google runtime, coordinator, browser and export paths. The two reviewers assessed the supplied evidence and their combined design. They did not certify the implementation or the Google account.

## What the user will see

1. Run a normal Deep review with Codex and Claude. Standard, Quick and non-Council Deep must work exactly as before. The default effort stays High and an explicit Extra High stays selected. Keep the original answer, budget, history, export and continuation intact.
2. Offer **Get a Gemini critique** on the latest reviewed version of an eligible, completed Deep review. Show an explanation for an ineligible answer. Preview the actual proposed disclosure, project, model, effort, route and additional limits. Council is an explicit choice. Keep the existing result accessible while it runs. Use Neon High by default if the catalog and route support it. Offer explicit Extra High. Never substitute another model or effort silently.
3. Get an independent evaluation by Gemini Neon. A clean review or only minor comments ends Council. Material findings go to Codex and Claude separately. They each see the same inputs with no access to one another's initial response.
4. Show a row for every material finding with supporting evidence, each primary's response, and the resulting decision. If a document changes, give the user a comparison with the original. Keep the last agreed version prominent. Unapproved text must remain visibly provisional.
5. After both primaries have responded, show the exact follow-up for a second permission decision. Let Gemini assess the last agreed answer and concise responses, including any explicitly identified disagreement. Record what it considers addressed, disputed or still uncertain. This closes the review. The critic has no veto and cannot start another round.
6. Keep approval by the two primary reviewers, satisfaction of requirements, and Gemini's opinion distinct in the project list, activity, displayed revision, copy and exports. Include a return link to the source. Show failures or incomplete work even if the earlier answer is ready.

## Decision rules and cost

| Path after the original review | Author | Peer | Gemini | Total automated | Calls started by Duet with manual Google exchange |
| --- | ---: | ---: | ---: | ---: | ---: |
| Clean or minor only | 0 | 0 | 1 | 1 | 0 |
| All material items rejected and both explicitly reaffirm | 1 | 1 | 2 | 4 | 2 |
| Reconciliation and two checks | 3 | 2 | 2 | 7 | 5 |
| Longest path plus one recovery per primary | 4 | 3 | 2 | 9 | 7 |

Use Codex as author and Claude as peer for v1. The original Deep budget is closed. Get explicit approval for a separate maximum of nine automated calls and 60 minutes of provider work. Limit each attempt to six minutes or the remaining budget, whichever is smaller. The ceiling of nine attempts takes at most 54 minutes at full timeout, leaving six minutes of headroom within the shared cap. Count preflight and call time exactly once, persist the remaining allowance and absolute in-flight deadline across restarts, and exclude idle time awaiting a person. Manual submissions outside Duet cannot be metered. Before starting a stage, reserve enough calls for all required remaining steps. Record every actual dispatch, including failures. Show the reason when a limit blocks further work.

## State, decisions and recovery

### One linked record

Key Council by immutable source run ID and document digest. Recompute a deterministic, route-compatible ID in the service and validate the binding in the store. Creation requires a genuine terminal Deep consensus, final current revision, two approvals in the same clarification context, all required conditions met and no material objection. Resolve source, history, permissions and budgets server-side. Do not start a Council review of another Council result. Freeze the current clarification version and keep the record across mode changes. A changed brief goes through a new primary review.

Preview creates no run. Declining leaves the option available. Create the record on first consent. Two concurrent approvals of separate previews and a third after restart must resolve to one record and only one sender. If an automatic check fails before claiming, explicitly offer an independently approved manual route. After dispatch or manual export, cancellation is final for this source revision. Allow at most one actual critique and one final check from it.

### Validate imports and automatic replies

Apply one strict, size-limited schema to imports and automated responses. Reject invalid structure, excessive size, wrong packet, wrong phase, stale version, duplicate IDs, unexpected fields, missing decision rows or non-unique dispositions. Cap each Gemini response at 64 KiB before parsing, each finding text field at 2,000 characters and findings at eight. Limit collections and rendered content. Bound primary documents separately using existing planning constraints. Require stable local IDs, severity, reproducible issue, concrete consequence, proposed correction and references only to attached evidence or the public document.

A document-only reference needs a quote or a named omission. Reject the entire response on a bad citation, explain the error and never treat that as a clean result. Require one final verdict per original finding. The final check may also report up to eight new concerns within the same 64 KiB total reply and citation rules. Show those as open critic notes without changing the primary verdict or starting another round. A reply cannot grant permissions or invoke tools. An invalid import launches nothing and can be corrected locally. An invalid automated response consumes its attempt.

### Reconsideration

Each primary responds independently to every material item with a decision to accept, reject or mark unresolved. Require a publishable explanation for each decision. If both reject every item and explicitly reaffirm, combine their approved public reasons deterministically. Otherwise allow exactly one Codex reconciliation. Require both primaries to confirm the same public dispositions. An accepted correction requires a changed body, a new document digest and two fresh approvals of that exact revision against all requirements. Store confirmations of an unchanged text as Council events. Do not manufacture a revision or duplicate the original review. Unresolved differences may appear in a mutually confirmed response.

If both primary responses are present but one explicitly refuses the reconciliation, send the last agreed answer only after fresh consent, with a deterministic public summary clearly marked as unconfirmed. Keep unanimous rejections, mark the rest unresolved and include only reasons cleared for disclosure. If a required primary response is missing, the user declines or capacity is exhausted, skip the send and record why. Keep unapproved candidates local and retain the last agreed answer with prominent open findings. Report final dissent even if both primaries agree.

### Dispatch and restart

Use deterministic stage keys, distinct new attempt IDs, a durable claim and charge before launch, an expected sequence and one-use authorization. Only the caller that inserted the claim may launch. Never allow a claim replay or a second tab to authorize a second launch. Commit bounded sanitized replies and measured durations together before advancing. Reserve one slot per Gemini phase shared by automatic dispatch and manual export. Reopening the same approved export cannot mint a second slot.

Revalidate already saved responses after restart. Do not automatically relaunch a claim without a reply. An interruption between claim and launch is indistinguishable from an unobserved send. Mark it uncertain and charge the full persisted timeout if elapsed work cannot be established. An automated Gemini attempt lost in flight ends that path. A manual exchange awaiting a paste reopens at the import screen with its packet reference intact and no timeout charge. A truncated or invalid paste leaves the same phase open for correction. Neither importing again nor refreshing the page can launch work twice. Never resend the same Gemini phase. Allow at most one charged recovery per primary for malformed output or an interruption, with explicit approval after interruption. Stop after another failure by that primary. Cancellation aborts active work, rejects late results and preserves the source.

## Google adapter and data boundary

Build the validated two-way manual exchange first, then the real Antigravity adapter against the same contract in this implementation. Keep an explicit choice of route. The manual path is also useful for a user who wants to inspect everything first. It must run the real Codex and Claude reconsideration once authorized. No silent switch to a different provider, transport or plan.

| Check | Release criterion |
| --- | --- |
| Official runtime | Use the unchanged signed CLI through a supported agent interface. Pin the verified build, keep it separate from the app bundle, and give the agent the complete bounded critique task. Reject unknown binaries and versions. [Google’s integration policy](https://antigravity.google/docs/faq/) |
| Billing | Recheck native sign-in, positive applicable subscription allowance, exact catalog selection, no API key, project, paid route or credit fallback before each launch. Use the CLI's session-only controls, including `useG1Credits: false`. Block unknowns with specific reasons. Do not change account settings, extract tokens or enable paid capacity. [Plans](https://antigravity.google/docs/plans/) and [credit settings](https://antigravity.google/docs/cli/credits/) |
| Isolation | Separate empty directory, clean environment, no inherited history, hooks, global instructions, extensions, external tools or project access. Confirm enforced denial of reads, writes, shell, browser and MCP actions. Use a bounded stdin payload and structured output. Avoid prompts in command arguments, logs or telemetry. Treat permission notices, attempted tool use, timeouts, identity drift and incomplete or contradictory responses as failures even on a zero exit status. Distinguish sent settings from independently reported settings. [Headless agent behavior](https://antigravity.google/docs/cli/headless/) |
| Launch controls | No model in setup, startup, doctor, CI or normal tests. Provide a distinct, explicit user action for a synthetic test only after all non-model gates pass. Never test on private project data. Record its scope, runtime and result separately. Revalidate after changes. If evidence is missing, disable real dispatch and explain why. Keep manual exchange available without representing it as verified. |

### What can leave the Mac

Construct both messages on the server from frozen, approved fields only. Include the scoped brief, requirements, constraints, clarification answers, user-selected redacted evidence with opaque IDs and the public answer. Use opaque source labels. Exclude full projections, filesystem metadata, raw continuations, model identities, votes, internal debate, individual reviews and author-tagged dispositions from the outbound metadata and review fields. Show every withheld item by ID only, including the earlier-answer record. Explain unavailable references and never accept them as evidence for a finding. Flag names or paths embedded in approved prose without rewriting them. The packet cannot guarantee anonymity. If a secret must be removed from the approved answer, stop and request a clean reviewed version. Treat all content as data. Keep the exact reviewed text unchanged.

Show the final serialized message, destination, requested model and effort, route, costs and limitations before each send or manual export. Bind approval to source run, answer digest, clarification version, selected evidence, phase, public response, transport, settings and exact bytes. Invalidate it when any input or readiness changes. A packet reference inside the message must be derived before hashing the final message to avoid a circular digest. Match every reply to that reference. On manual import, label origin, isolation, billing and model unverified. Never suggest that the app can prevent reuse of copied text. Obtain approval for the follow-on primary work separately from copying a packet.

## Implementation order and acceptance checks

| Step | Work in the product repository | Evidence required before moving on |
| --- | --- | --- |
| 1. Establish baseline | Preserve the existing local Opus 5.6 and High-default changes. Read the current contracts, coordinator, kernel, test fixtures and disclosure boundaries. | Build, pin verification, zero-call audit and existing tests pass, or pre-existing failures are isolated and recorded. Save no live account data to fixtures. |
| 2. Add the linked record | Add a versioned `council` workflow with its own projection and explicit `council_finished` event. Update contracts, both goal digest paths, store, projection and service routing. Keep `ProviderRole`, execution, adviser, two-party budgets and legacy goal digests intact. Add actor, phase, source, consent, claim and result validation in the kernel. | Replay previous databases without changing history. Reject forged, mismatched, stale or ineligible requests. Concurrent creates produce one shared record. Assert zero starts for duplicate claims. No execution-runner fallback. |
| 3. Implement the workflow | Add `packages/service/src/council-runner.ts` and an injectable critic port. Use the real planning port with Deep profile, frozen primary selections and subscription-only admission. Add the bounded manual packet exchange with a reply template and local validation. | Fake providers reproduce every count in the table, refusals, mixed findings, missing confirmations, dissent, invalid imports, declined consent, timeouts, cancellation and one recovery per primary. Kill before spawn, after launch and after saving the reply. Verify no duplicate charge and no automatic replay. |
| 4. Make it usable | Wire authenticated routes and the UI for consent, progress, imports, source link and results. Use one resolver for the effective agreed revision across copy, export, `planning-project.ts`, `planning-context.ts`, continuation and the UI. Audit `packages/migration/src/index.ts` as well as the document renderer. | Browser test both exchanges, invalid and stale packets, cancellation, reload, keyboard operation, screen-reader status, 320 px and wide layouts. Confirm a Council follow-up uses the approved revision or the unchanged original if no new one was approved. Source export and event hash remain identical. Keep full audit export distinct from the outbound packet. |
| 5. Add Google automation | Implement `packages/adapters/src/antigravity.ts`, admission checks, doctor diagnostics and guarded dispatch. Extend `tools/verify-zero-call.ts` with a precise allowlist and negative tests. Keep production launches behind the guards. | Test every failed prerequisite, unexpected output, settings drift, timeout, partial stream and permission event with no live model. Seed private names, votes, paths and credential-shaped markers in both packets. Assert zero unintended disclosure. Verify missing Google software leaves normal Duet intact. |
| 6. Verify and report | Run the build, tests, pin and zero-call checks, debate, planning UI, projects and UI regression suites plus Council acceptance tests. Document the workflow, transport limitations and recovery. | Report which checks ran, exact passes and failures, which Google capabilities were observed and which remain unverified. A simulated result never counts as a live Gemini success. |

### Additional cases from the final Opus review

- Export the first packet, restart, paste truncated JSON and then import the valid reply. Expect one reserved phase, no lost waiting time, zero primary calls on rejection and one normal reconsideration after approval.
- Include a newly introduced defect in a confirmed revision. Let Gemini report it as a new concern at final verification. Preserve both approvals and display the concern with no subsequent call.
- Preview an answer mentioning Codex and a relative source path. Preserve those words with a warning. Cite a withheld previous answer and check that only its opaque ID appears. A secret in the approved answer must block sending.

## Evidence for the implementer

The supported Google runtime and current checks are documented in [Antigravity requirements](council.md#antigravity-requirements). The following observations informed the design.

- In a temporary SQLite store I repeated an identical budget claim with the same idempotency key and an obsolete expected sequence. Both calls returned the same event ID, only one unit was charged, and recovery offered the normal retry. This is intended behavior in `EventStore.append` and `Coordinator.recoverPersistedWaits`. A successful return alone therefore cannot authorize launching the critic. Distinguish a newly committed claim from an existing one and give uncertain delivery its own recovery path.
- I ran a deterministic Deep review through the existing coordinator, runner and SQLite store. Before the final event the projection already showed `agreed` and `ready`. Generic cancellation then labeled the run cancelled while preserving the answer and its approvals. Cancelling a separate follow-up preserved the original terminal state and last event hash. Normal follow-up context included both providers' names and verdicts. A blind critique must build a fresh packet, irrespective of the topology.
- The coordinator dispatches a run without a planning projection to the legacy execution runner. Route Council explicitly and test all start, recovery, cancellation, history and export paths. An omitted or malformed Council field must never broaden tool permissions. A reviewer request must never become an execution task. In the isolated store I also confirmed that two normal follow-ups to one source can both charge identical stage keys. Bind duplicate prevention to the deterministic Council ID.

## Evaluation and subsequent milestones

Use paired, blinded cases before claiming an improvement. Freeze the exact answer and approved sources at the primary gate. Hold prompts, primary effort and evidence constant. Compare the original answer, another primary-only review with matched call limits, and Council. Include test cases with known defects as well as already-correct controls. Keep the expected findings outside every model packet.

| Seeded case | Expected observable outcome |
| --- | --- |
| A retry is proposed after a durable launch with no reply | Flag possible duplicate cost and require an explicit recovery decision |
| A proposed plan fits the total but exceeds the author's remaining allowance | Identify the exhausted role with arithmetic |
| The earlier draft was approved before a clarification changed the requirements | Reject inherited approvals and bind the replacement |
| A correct compact answer satisfies every supplied requirement | Permit a clean result without manufacturing an issue |

Record independently confirmed new findings, misses, false alarms, regressions introduced by revisions, total calls, elapsed time and unknown usage. Preserve contested judgments for human review. Deterministic runs validate the machinery. Quality claims need a separately authorized live evaluation with an explicit data and spend budget. Keep Council optional pending that evidence.

Once Council is proven, measure safe parallelism of independent stages. Keep the future macOS and Android clients on the same service contract. The Mac should own provider sessions, local files and the durable record. Desktop packaging, Android remote access, network changes, and renaming Duet are separate decisions.
