# Quorum Desktop · first Mac release

> Historical Mac implementation plan. For the shipped workflow, see the [review guide](reviews.md) and [Council limits](council.md#costs-and-recovery).

**Proposed implementation plan.** A separate session wrote the [proposal](quorum-desktop-proposal.md). Codex and Claude approved [version 2](quorum-desktop-reviewed.md) in Duet. Gemini reviewed that version. This handoff incorporates the critique, Claude’s two remaining requests and local feasibility checks. This revision awaits review.

## Decision

Build an Apple silicon app that opens from Finder into searchable Duet history. Use Swift and AppKit for the window, folders and process supervision. Reuse Preact in one WKWebView. Keep Node responsible for reviews, drafts, sessions and storage. Tauri adds Rust and still requires Node supervision. Choose Swift for this Mac. Measure memory before judging performance.

Change two storage decisions. Restoring a directory could replace a lock inside it, allowing two writers. Keep the lock outside. Exclusive database access can block a separate backup connection. Back up through the owning connection.

Quorum remains a working name. Defer parallel reviews and a native redesign. A future Android companion could receive revocable, read-only access to selected results. Keep credentials, provider clients and storage on the Mac.

## 1. Launch from Finder with sample history

Build a signed local app using temporary data and simulated providers. Bundle Vite assets, compiled JavaScript workspaces, locked dependencies, the [pin manifest](../pin-manifest.json), verified arm64 Node 22 and the pinned Claude SDK and CLI. Audit signatures, links and libraries. Launch directly with a restricted environment.

Test without Chrome, Terminal, Homebrew, a checkout or development tools. Locate installed Codex via the manifest. A version or schema mismatch blocks new reviews, preserves offline history and explains that a compatible app update is required. Validate installed Antigravity by version, hash and signing team. Its absence disables Gemini alone.

## 2. Keep access private

Use random-port loopback, a private pipe, single-use startup credentials and memory-only WebKit sessions. Restrict navigation to the exact origin. Deny popups. Preserve cookie rotation, request forgery protection and content restrictions.

On confirmed expiry, request fresh credentials through the pipe. Invalidate the old session and refresh reads without replaying submissions. Test hostile origins, replay and expiry during Start. Offer user-initiated official sign-in outside WebKit and Retry after validating each provider’s login flow.

## 3. Protect existing projects

1. Confirm the canonical storage directory. Contact its desktop instance to focus an existing window. Acquire an external SQLite guard per directory across desktop, CLI, migration and restore. Recheck for a starting instance on contention.
2. Verify legacy shutdown, including idle CLI owners. Reuse the launcher’s ownership and stale-socket checks. Leave active Duet processes alone.
3. With writers stopped, inspect schema on a disposable snapshot including committed journal data. Reject unknown versions before changing originals. Prove exclusive ownership with an actual database operation before server construction.
4. Back up every database through its owning connection. Snapshot managed files. Verify integrity, event chains, counts and hashes. Keep the guard through v1 migration. Preserve v2 in place.

Test ten simultaneous launches, aliases, legacy owners in both orders and interrupted migration. On uncertainty preserve originals and offer separate empty storage. Rehearse rollback with newer reviews intact. Preserve newer state and require explicit loss approval before restoration.

## 4. Keep the familiar workflow

Preserve project identity, explicit continuation, search, drafts, revisions, Gemini history, export and historical execution records. Keep planning read-only. Check subscription allowance before every dispatch, including retries. Block unknowns, credits, overages and API fallback.

Default to Standard, Codex’s catalog choice, Opus 5.6 and High. Retain model, effort and budget controls. Deep defaults to automatic Gemini Neon High. Before Start, disclose that Google receives the brief, constraints, conditions, clarifications and approved text, which may quote files. Allow nine extra calls and 60 minutes plus a possible connection test. Exclude attachments and private debate.

After joint approval and satisfied requirements, request a critique. Clean or minor feedback ends review. Material findings trigger independent reconsideration. Require agreement and fresh approvals for changes before one final check of the answer, findings and public response. Preserve the original on refusal. Test exact call counts and zero automatic Gemini calls outside enabled Deep reviews.

## 5. Recover without duplicate sends

Closing hides the window. Quit exits when idle. During reviews offer Keep running or Stop and quit. Log intent before dispatch, then process identities and outcomes privately. When stopping, interrupt providers. After 20 seconds terminate only verified survivors. Block new work until reconciliation. Never automatically repeat uncertain sends. Test sleep, crashes, shutdown and relaunch at every handoff.

## 6. Prove it on 8 GB

Run one review at a time. Sample memory pressure every five seconds. Pause new stages at yellow or red. After three unknown readings show diagnostics and Retry. Keep history usable.

With 100 tasks, target searchable history within five seconds at the 95th percentile across 20 cold launches. Measure the whole process tree under normal workloads. Target under 3 GiB, at most two consecutive red readings, cancellation feedback within one second and provider exit within 25 seconds. Repeat the 20 browser scenarios in packaged WebKit before live validation.
