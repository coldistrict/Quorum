# Reviewing a plan in Quorum

Start with a decision, the constraints that matter and any evidence the reviewers can use. Put each non-negotiable requirement on its own line in **Context and limits**. Both reviewers check those requirements against the same document. Inspect the evidence and any remaining objections before acting.

![New collaboration with the default Standard mode, Codex and Claude at High effort](images/new-review.png)

## What each provider sees

Codex and Claude start with the same brief and a snapshot of the evidence. Neither gets the other’s draft until cross-review. Each stage uses a separate session. The [local coordinator](../packages/service/src/planning-runner.ts) routes the responses and tracks limits. It does not cast a vote. Codex writes the combined draft. Both providers review that exact revision. They can approve it, ask for a change or disagree. A changed draft needs two new reviews.

The default uses the Codex catalog’s default model and Claude Opus 5.6 at High effort. Change the model and effort before starting. You can compare requested settings and reported settings in **Call history**. An unreported effort remains unconfirmed. A conflicting report stops the stage.

Choose a project folder only if the reviewers should receive a top-level file listing, its README and any selected text files. Selected files take priority within the shared 160,000-byte limit. The automatic README is limited to 64 KB. Oversized or binary files can be omitted. Check the evidence list. Planning calls have no shell, browser or filesystem tools.

Automatic Gemini review sends the brief, constraints, requirements, clarifications and approved text to Google. Later checks also include the findings and agreed response. The answer may include details copied from a file. To preview first, turn off automatic review and use **Get a Gemini critique** on an eligible Deep result. The preview workflow also lets you select evidence. See [Council](council.md) for the exact boundaries and failure cases.

## Limits

| Mode | Challenge rounds | Automatic revisions | Calls per reviewer | Combined calls | Provider work |
| --- | ---: | ---: | ---: | ---: | ---: |
| Quick | 1 | 1 | 6 | 10 | 10 min |
| Standard (default) | 1 | 1 | 9 | 16 | 12 min |
| Deep review | Up to 10 | Up to 10 | 30 | 60 | 120 min |

These [defaults](../packages/contracts/src/index.ts) share a budget. A complete first pass takes seven calls. Each extra challenge round adds two. A revision with two reviews adds three. Clarifications, retries and rejected responses also consume calls. Deep can finish early if the reviewers agree, repeat their objections or are unlikely to have time for a full revision.

When both providers work at once, elapsed work counts once. Time asleep or waiting for the user, memory or a queued review is excluded. Standard can offer **Extend budget** for a focused revision within the combined limit. **Keep partial result** saves an incomplete document when available.

Automatic Council has a separate ceiling of 15 calls and 60 minutes, plus a possible connection test. Material findings allow up to two rounds of reconsideration. Gemini can disagree after both primary reviewers approve. Quorum keeps the last jointly approved version and lists open points.

## Inspect and continue

- **Live activity** shows the current stage and remaining budget. Select a response in **Call history**. Use the version selector to compare the text or **Stay on this version** while a revision runs.
- **Export Markdown** saves the latest answer with audit material. For just the visible text, use **Copy answer**. Treat exports and session records as private.
- **Automatic** reuses a folderless project for an exact trimmed brief. A matching title alone does not carry context. **Continue in project** lets you include the earlier answer, requirements, feedback and open issues as unverified context. Enter the requirements for the new review separately.
- Codex stage threads are archived by default. Where available, **Open in Codex** restores the saved thread. **Open in Claude Desktop** uses the recorded Claude Code session and folder. Native sidebar placement varies. See [Duet’s project checks](duet-workspace.md).

## History and recovery

A fresh Mac history is stored under `~/Library/Application Support/Quorum/history`. Duet defaults to `~/Library/Application Support/Collaboration`. **Back Up and Open** adopts the existing folder in place. **Start Empty** leaves it separate. Use **Quorum → Choose History Folder…** to change locations. The [storage service](../packages/service/src/state.ts) guards the directory against concurrent writers and verifies a backup before adoption or migration.

The SQLite history contains events and saved views. Documents and exports live under `documents/` and `exports/` in the history folder. Quorum keeps backups and recent service logs under `~/Library/Application Support/Quorum/`. Providers can retain their own session records. Redaction is best effort. Review selected material before sharing it.

Quorum queues reviews and normally runs independent pairs in parallel. Under memory pressure, the reviewers take turns. Critical pressure or less than 10% free memory can pause new calls. A memory hold can clear automatically after 30 seconds of acceptable readings, with longer waits after repeated pauses. Closing the window leaves work running. With permission, macOS can notify you when work stops or needs attention.

After a quit or crash, reopening the app does not dispatch calls. Check **Needs attention**. **Retry collaboration** reuses completed stages. Interrupted calls can still consume allowance. In Council, **Resume saved work** continues unsent stages and **Approve charged recovery** explicitly authorizes a replacement primary attempt. A Gemini message that may have gone out is never silently resent. **Cancel** ends the review. Use the recovery actions only for interrupted or paused work.

To restore a verified backup, quit both apps. Run `node --import tsx tools/restore-backup.ts "/path/to/backup-folder"` from the checkout with the actual backup directory. The [restore tool](../tools/restore-backup.ts) identifies the original destination, checks for newer work and stops if it would be lost. Review its report before considering an override. Replaced data is set aside in `preserved/`.

[Setup](setup.md) · [Verification](verification.md) · [Quorum](../README.md)
