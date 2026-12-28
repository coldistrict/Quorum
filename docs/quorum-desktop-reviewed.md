# Quorum Desktop — implementation plan for the first Mac release

> Historical Mac design review. For the shipped workflow, see the [review guide](reviews.md) and [Council limits](council.md#costs-and-recovery).

**Design review · Version 2**

Codex and Claude approved this revision against all three design requirements. Gemini identified seven material issues and one minor note. Claude requested changes to the next draft, so Duet retained version 2 and sent no final check.

The [original proposal](quorum-desktop-proposal.md) came from a separate planning session. The decision and six milestones below reproduce the text that Gemini reviewed. Use the [updated implementation plan](quorum-desktop-plan.md) for the proposed corrections. In particular, keep the external guard throughout migration.

## Decision

**Keep** Quorum as a working name. Use Swift/AppKit, one WKWebView, Preact and a supervised Node service owning reviews, sessions and storage. Retain schema v2 in place and Duet’s review rules. Swift requires custom packaging and lifecycle work. Tauri 2 adds Rust and still needs Node supervision. Portability offers little benefit here. Neither has demonstrated lower memory use.

**Change** the lock location because restoration could replace an internal lock. Exclusive SQLite access might block a second backup connection. Prototype backup through the owning connection. Persist drafts through Node and pause on unknown memory pressure.

**Defer** parallel drafts, native redesign and Android. Future paired Android access requires revocable read-only grants for selected results. Keep clients, credentials and storage on the Mac.

## 1. Package the application

Bundle compiled JavaScript workspaces, Vite assets, locked dependencies, checksum-verified arm64 Node 22, the manifest and Claude Agent SDK 0.3.358 with CLI 2.1.358. Validate installed Codex CLI 0.180.0-alpha.5.1 and both schemas. Select installed Antigravity through native settings. Pin its verified version, hash and signing team. Failure blocks Council alone.

**Gate** — Launch the signed app from Finder without Terminal, Chrome, Homebrew, checkout or development tools. Audit dependencies and signatures. Reject altered binaries. Verify WebKit navigation, copy and export.

## 2. Secure desktop access

Use random-port loopback, a private pipe for readiness and single-use bootstrap, nonpersistent WebKit and memory-only sessions. Clear capabilities immediately. Enforce exact Host and Origin, rotating HttpOnly SameSite Strict cookies, CSRF and content restrictions. Deny external navigation, popups and general native commands.

Allow only approved provider exchanges externally. Use official authentication and Retry preflight. Hide packaged Claude login until credential isolation, cancellation and subscription checks pass.

**Gate** — Reject replay, forged origins, expired sessions and browser cookies. Renew privately without resubmission or secret logging.

## 3. Protect history

Prototype before server construction, which already accesses storage. [E9]

1. Hold an exclusive transaction on a permanent SQLite guard outside replaceable state, keyed to the canonical root. Include desktop, both CLI paths, migration and restore.
2. Confirm legacy shutdown and retire unguarded launchers. Claim Duet’s socket, then attempt exclusive main-database access without waiting. Focus existing Quorum. Conflicts may reopen Duet in Chrome. Show “Finish there, quit Duet, then Retry.” Never kill it.
3. Confirm custom roots. Reject unknown schemas. For v1, close and release ownership, perform separately guarded migration with verified backup, then reacquire.
4. Quiesce writers before adoption or upgrade. Back up the main database exclusively through its owning connection, including committed WAL data. Snapshot every other persistent file, including any adviser database. Verify staged integrity, event chains, counts and hashes before handing the connection to the event store.

Rollback uses guarded, subscription-only Duet against current data. For corruption, preserve newer state and obtain loss approval before offline restoration. Never merge histories.

**Gate** — Require one writer across ten launches. Test aliases, idle and active legacy owners in both orders, failed backups, migration, staged restoration and rollback with newer reviews. If exclusion or backup fails, preserve originals and offer separate empty state. Adopt history only after all gates pass.

## 4. Preserve everyday reviews

Provide offline search, Needs attention, Gemini history, native folders, exact brief matching, explicit continuation, progress, revisions, session reopening and Markdown export.

Default to Standard, Codex’s catalog default, Opus 5.6 and independent High efforts. Retain Opus 5.5, explicit Fable, Medium, Extra High and shared budgets. Enforce isolated, redacted, tool-free planning. Reject execution, adviser actions, credits, overage, API keys and unknown allowance before dispatch, including retries.

Deep defaults to Gemini Neon High with Extra High available. Before Start disclose Google’s receipt of the brief, constraints, conditions, clarifications and approved text, potentially quoting files. Exclude attachments and private debate. Allow nine extra calls and 60 minutes plus a possible connection test. Require joint approval and satisfied conditions before critique, independent reconsideration, fresh approval of changes and one agreed final check including findings and response. Preserve originals and manual previews.

**Gate** — Offline fixtures must reject conflicting model or effort reports, mark missing effort unconfirmed, preserve sources and produce zero automatic Google calls outside enabled Deep review.

## 5. Recover safely

Closing hides the window. Quit defaults to Keep running. Stop and quit or parent-pipe loss stops admission, interrupts providers, waits up to 20 seconds, terminates verified survivors and confirms exit before closing streams, storage and ownership.

Persist descendant identities, dispatch intent and outcomes. Swift cleans up verified survivors after service failure. Disable dispatch through startup and reconciliation. Count uncertain attempts and require explicit resolution. Never automatically resend. Wake or stream loss reconnects and refreshes without resubmission.

**Gate** — Test sleep, forced service termination and crashes around every dispatch. Require zero startup calls, duplicates and orphan helpers.

## 6. Measure on 8 GB

Queue one active review. Retain yellow, red, service-memory and lag protections. Explain and resample unknown pressure while suspending heavy work.

**Gate** — Require p95 searchable history under five seconds across 20 cold launches with 100 tasks. With usual applications open, complete a Deep fixture review and a separately authorized live Deep review. Measure peak whole-process memory and pressure every five seconds. Allow at most two consecutive red readings. Test cancellation separately, requiring visible acknowledgment within one second and provider exit within 25 seconds. Block release if admission or completion fails.

## Implementation notes from the review

- After implementation is separately requested, build the fixture-only bundle and inspect every storage connection, including adviser storage. Prove the ownership and backup sequence before touching real history. Never independently open or checksum the live main database while testing exclusive ownership.
- Resolve bundle resources internally, launch without a shell using an allowlisted environment, preserve vendor signatures and inspect transitive libraries and symlinks. Validate missing-provider diagnostics while retaining offline history access.
- Run isolated workspace, zero-call, browser and Council suites with external networking denied. Confirm the actual scenario inventory and repeat critical flows in packaged WebKit, including keyboard navigation, folder cancellation, draft restoration, session expiry and verified native handoffs.
- Preserve canonical folder identity and complete trimmed-brief matching, optional prior-answer inclusion, on-demand Codex project lookup and existing profile budgets. Test subscription preflight and every dispatch, including corrections, retries and connection tests. Require zero unauthorized dispatches.
- Exercise committed WAL recovery, managed-file consistency, verified restoration and rollback with newer reviews. Include forced termination immediately before and after every provider handoff. Keep dispatch disabled if survivor reconciliation fails.
- Measure the complete Swift, WebKit, Node and provider process tree on the target Mac. Obtain separate explicit authorization and bounded budgets before live testing. If admission, cancellation or memory gates fail, paginate history, bound retained activity and retest.

## Reviewer assumptions

These assumptions describe what the reviewers could establish from the supplied material. They refer to the proposed Mac app. The review itself ran in Duet.

- This is a design recommendation based exclusively on supplied snapshots. No prototype, installation, provider invocation or performance measurement was performed.
- The separate SQLite guard, exclusive main connection, same-connection backup and event-store handoff require experimental confirmation. SQLite behavior is not established by the packet.
- Official subscription logins may be reusable. Packaged authentication, runtime compatibility and current model availability remain unverified.
- The 20-second interruption deadline, sequential queue and numerical performance thresholds are provisional engineering defaults. The usual-applications workload should be recorded for reproducibility.
- Electron remains a contingency requiring separate compatibility and memory benchmarks if essential WebKit workflows fail.

## Open questions and unverified assumptions

- The actual SQLite driver, adviser storage layout, legacy exclusion and same-connection backup remain unproven. Failure prevents in-place adoption.
- Packaged WebKit behavior, vendor compatibility, official sign-in and subscription readiness require testing on the target Mac.
- Persistent unknown memory pressure can block reviews. The override remains deferred pending evidence that it is safe.
- The 8 GB active-review thresholds are provisional. Real-provider memory use cannot be established by fixtures, and live testing requires separate authorization.
- The Council scenario inventory remains unverified. The previous reviews differed on whether the earlier performance gate was adequate. This revision supplies measurable active-review criteria without claiming subsequent reviewer approval.

## Source key

These inputs were available to Codex and Claude. Gemini received the brief with the complete proposal and the agreed document. Source files and private deliberations were excluded.

- **E1**  User brief, requirements and [the full proposal](quorum-desktop-proposal.md)
- **E2**  Top-level project inventory
- **E3**  [Open Duet.command](../Open%20Duet.command)
- **E4**  [package.json](../package.json)
- **E5**  [pin-manifest.json](../pin-manifest.json)
- **E6**  [packages/service/src/cli.ts](../packages/service/src/cli.ts)
- **E7**  [packages/service/src/launcher.ts](../packages/service/src/launcher.ts)
- **E8**  [packages/service/src/auth.ts](../packages/service/src/auth.ts)
- **E9**  [packages/service/src/server.ts](../packages/service/src/server.ts)
- **E10**  [packages/service/src/resources.ts](../packages/service/src/resources.ts)
- **E11**  [packages/ui/src/review-settings.tsx](../packages/ui/src/review-settings.tsx)
- **E12**  [README.md](../README.md)
