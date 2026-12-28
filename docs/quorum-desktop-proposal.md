# Quorum Desktop

> Historical Mac proposal. For the shipped workflow, see the [review guide](reviews.md) and [Council limits](council.md#costs-and-recovery).

Quorum is a working name. **Build a local Apple silicon Mac app with Swift, AppKit and one embedded web view.** Double-clicking it should open the workspace with no Terminal, Chrome, checkout or development tools required. Keep Duet’s Preact interface and Node service. The service remains the sole owner of reviews, provider sessions and persistent state.

## Why this fits

Duet’s Finder launcher currently installs missing dependencies, conditionally builds the UI and runs TypeScript through tsx. The build type-checks the service without emitting it. Replace that launcher with a packaged child process and render the existing same-origin UI in a native window. Apple provides both process control and navigation delegates. [Process](https://developer.apple.com/documentation/foundation/process) · [WKWebView](https://developer.apple.com/documentation/webkit/wkwebview)

Tauri 2 offers cross-platform packaging but adds Rust and still requires packaging and supervising Node. Swift gives up shell portability. That is a reasonable trade for one Mac and a possible companion. A full SwiftUI rewrite would duplicate the composer, live updates and Council recovery screens. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) · [Sidecars](https://v2.tauri.app/develop/sidecar/)

Read-only inspection found arm64, Swift command-line tools, AppKit and WebKit SDKs and Node 22. Rust and Cargo were absent from the command path. The expected Codex executable exists. Claude and Antigravity binary hashes matched, and Antigravity passed its signing check. No provider ran. Packaged execution, account readiness and model availability remain unverified.

## What users see

- **Open.** Show searchable projects, Needs attention and Gemini history immediately, even offline. Load Codex projects on demand. Command-N opens a brief, Command-F focuses search. Use a native folder sheet. Keep canonical folder identity, exact trimmed brief matching for automatic projects, separate projects and explicit continuation with optional prior answers.
- **Compose.** Keep Standard selected, Codex’s catalog default, Claude Opus 5.6 and High for both. Preserve independent Medium and Extra High choices, explicit Fable selection and existing limits. Quick, Standard and Deep with automatic review off use only Codex and Claude. Show the shared call and time budgets beside Start.
- **Review.** Deep defaults to automatic Gemini Neon at High, with Extra High available. Before Start, explain that Google receives the brief, constraints, conditions, clarifications and approved text, which may quote files. Exclude attachments and private debate. Disclose nine additional attempts and 60 minutes, plus a possible separate connection test.
- **Follow progress.** After both reviewers approve the latest answer and conditions pass, follow the linked critique only while viewing its source. Material findings trigger independent reconsideration. Require fresh joint approval for changes and agreement before one final Gemini check with findings and public response. Preserve the original, manual previews for eligible answers, cancellation, revisions, call history, verified native session handoffs and Markdown export with private audit. [Council behavior](council.md)

## Delivery order

### 1. Prove packaging with fixtures

Build an ad hoc signed local app against temporary state. Bundle the Vite output, compiled service workspaces with JavaScript exports, pin manifest, locked runtime dependencies and a checksum-verified [Node 22 arm64 release](https://nodejs.org/en/download/archive/v22.22.2). The installed Node links Homebrew libraries. Check the packaged dependency tree for external links and preserve vendor signatures and hashes. Resolve resources from the bundle, scrub the environment and launch without a shell.

Keep installed Codex CLI 0.180.0-alpha.5.1 with stable and experimental schema checks. Package Claude Agent SDK 0.3.358 with its platform CLI 2.1.358. Replace Antigravity’s checkout-relative lookup with a native setting for the separately installed 1.6.4 executable. Recheck hash, signing team, version and isolated session policy. Missing Gemini blocks Council alone. Show provider-specific remedies and Retry preflight. Assume existing official subscription logins. Claude’s interactive login helper needs separate validation before promising in-app onboarding.

### 2. Secure the desktop service

Add a desktop entry beside the CLI. Start the server on a random loopback port. Return readiness and a one-use launch fragment through a private pipe. Keep it out of arguments, logs and disk. Strip the fragment after exchange. Use a [memory-only web view](https://developer.apple.com/documentation/webkit/wkwebsitedatastore/nonpersistent%28%29) and process-local desktop sessions isolated from durable browser sessions. Retain HttpOnly, SameSite Strict, rotation, CSRF, Host, Origin and content security checks. Allow only the exact service origin, deny popups and expose no general native commands. On expiry renew privately and refresh state without replaying uncertain submissions.

Enforce planning-only operations server-side, including retries. Historical execution stays viewable. Keep redacted evidence, isolated stages and zero provider tools. Ordinary planning can currently accept existing credits. Force subscription-only checks at preflight and before every dispatch across all modes. Block unknown allowance, overage, credits, API keys and model or effort drift.

### 3. Adopt history safely

The launcher socket covers only browser auto-open. Before opening storage, require one shared exclusive lock on the canonical state directory for desktop, both CLI launch paths, migration and restore. Hold it through database close. Repeated launches focus Quorum. Refuse conflicting owners and require older Duet processes to exit. Backstop legacy clients with [SQLite exclusive locking](https://www.sqlite.org/wal.html#use_of_wal_without_shared_memory) before first access on the service connection. Prove exclusion before writes. Retire unguarded migration tools.

Reuse the Collaboration directory and schema v2 in place. Moving managed folders breaks recorded absolute paths. Confirm custom roots explicitly. Refuse unknown schemas and route v1 through the existing separate migration. Before projection rebuild or recovery, take a private [SQLite backup](https://www.sqlite.org/backup.html) including committed WAL data and snapshot managed projects, documents, exports and run files. Verify integrity, event chains, counts and file checksums. Abort on failure.

For rollback, quit fully and reopen current state with a lock-aware, subscription-only Duet build. Rehearse this with newer reviews present. For corruption only, preserve the entire newer state, verify a staged restore separately and require explicit approval of any lost work before switching back. Never merge histories or restore over a live WAL.

### 4. Make closing predictable

Closing hides the window. Keep reviews running while the app is open and Mac awake. Show active work in the Dock. Reopen to the same draft and selection. On wake or stream loss, reconnect server-sent events and refresh projections. Quit offers Keep running or Stop and quit. Stop admission, drain or interrupt providers, close streams and storage, then confirm child exit. Parent pipe closure triggers shutdown. Surface failures and recover interrupted work explicitly. Never repeat an uncertain Gemini send.

## Offline release gates

Use temporary roots, fake providers and denied external networking. Run existing workspace, zero-call and browser suites including all 20 Council scenarios. Repeat critical flows in the packaged WebKit app.

- Across 20 cold launches with 100 synthetic tasks, target a 95th percentile under five seconds to searchable history. Ten concurrent opens yield one writer. Launch, history and restart trigger zero model calls.
- Verify keyboard navigation, folder cancellation, copy, export, session expiry, forged origins, replay rejection, missing runtimes and exhausted allowance. Check exact dispatch counts, unchanged source files and zero calls to Google with Council off.
- Inject crashes during handoff, critique and final check. Test sleep, forced exit, stale locks, failed backup and rollback. Require intact event chains, matching documents, no duplicate sends and no orphan helpers.

**Later options.** Keep sequential stages within each review. Parallel drafts need atomic budget reservations, isolated cancellation and measured latency gains. A future Android companion could read selected results through a separately paired, revocable interface. Keep credentials and execution on the Mac and expose no network listener beyond loopback.
