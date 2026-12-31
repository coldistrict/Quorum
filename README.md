# Quorum

Quorum is a Mac app for reviewing a decision or plan with Codex and Claude. Give them one brief. They draft independently, challenge each other’s assumptions and review the same proposed answer. You can see what changed, where they disagree and which version each approved.

> Can we migrate 60,000 records in 150 minutes at 500 records per minute? Reserve 20 minutes for rollback. When should we stop, and how do we retry a failed batch?

![Quorum comparing Codex’s proposed cutoff with Claude’s plan for resumable batches](docs/images/cross-review.png)

*The screenshots show a fictional migration review with simulated replies. They predate the optional time limit.*

## What the review catches

The copy takes 120 minutes. With 20 minutes reserved for rollback, there are **10 minutes for validation and retries**. Codex proposes a hard stop at minute 130. Claude proposes checkpoints. But what if the database commits a batch and the acknowledgement never arrives?

**Quick** and **Standard** use Codex and Claude alone. Codex combines their proposals, then both review the same revision against your requirements. An edit needs fresh reviews. Agreement can still be wrong.

**Deep review** allows more rounds and enables [Gemini Council](docs/council.md) by default. Once both reviewers approve and the requirements pass, Gemini critiques the answer. Here it flags that retrying could duplicate 500 records. The reviewers respond independently and agree to commit each checkpoint with its rows. Gemini checks their response. Any remaining objections stay visible.

![Gemini’s duplicate-write finding, each reviewer’s response and the decision in Quorum](docs/images/council.png)

[See the revised plan](docs/images/revised-plan.png) · [See the new review form](docs/images/new-review.png)

## Build and run

Use an **Apple silicon Mac** with macOS 14 or later, Xcode Command Line Tools, Node.js 22 and npm. This is a source build, signed locally and unnotarized.

1. Clone the repository and build the shared interface.

   ```sh
   git clone https://github.com/coldistrict/Quorum.git
   cd Quorum
   npm ci
   npm run build
   ```

2. [Prepare the pinned Node runtime](docs/setup.md#prepare-the-mac-runtime) once. The app bundles its own copy. Then build and open it.

   ```sh
   npm run app:build
   open dist/Quorum.app
   ```

3. For live reviews, use the **Quorum** menu to sign in to Codex and Claude. You need the compatible ChatGPT Mac app and [supported ChatGPT and Claude subscriptions](docs/setup.md#provider-access). Gemini requires a separate Antigravity CLI and Google AI Pro access. Turn off **Automatic Gemini review** before starting Deep if you want just the pair.

**Duet** is the browser version. After the first step, run `npm start -- --open --subscription-only`. Quit one app before opening the same history in the other. [Setup, compatibility and verification](docs/setup.md)

## Beyond a question

- **Review a document you have.** Choose **A document I have** and paste it or open a text file. Both models check it. If they object, Codex suggests exact changes, both check those and your own version stays in the list.
- **Ask for a full plan.** Under **Review settings**, **Full plan** raises the word limit from 900 to 4,000.
- **Leave it running.** With **Keep going without me**, the models choose a sensible assumption instead of stopping to ask, and the answer lists each one. Quorum can recheck an exhausted subscription at a known reset if the request was never sent. Sign-in issues and uncertain sends need your attention.
- **Start building.** Quorum saves the finished plan in a project folder and opens Claude Code, Claude Desktop or Codex with an instruction to follow it. You review the instruction and send it yourself.

## How long can reviewers take?

**New reviews have no time limit by default.** Codex, Claude and Gemini can finish their answers, including revisions and final checks. Quorum checks in after 15 minutes without visible progress and after 30 minutes on a call even if it appears active. Silence can be normal. Choose **Keep waiting**, **Stop this call** or **Cancel review**. If you do nothing, Quorum keeps waiting.

A stalled call can hold up the queue indefinitely. For a predictable stopping point, set **Active review time** under **Context and limits**. The whole review shares your limit, including Gemini Council. Five minutes of parallel work uses five minutes. Queue time, sleep and fully paused periods are excluded. [How Quorum measures time](docs/reviews.md#limits)

Subscription limits, call and round budgets and the separate six-minute Gemini connection check still apply. Earlier reviews keep their original limits. Quorum uses the evidence you supply. More time does not give the reviewers access to experiments or external tools.

## Stay in control

- **Inspect** individual replies in **Call history**, compare document versions and see how each objection was handled. **Copy** or export the answer, or choose a folder where every finished answer is saved. **Continue in project** starts a follow-up with optional context.
- **Interrupt** a review with **Cancel** to end it. Closing the window keeps work running. Quitting during a review asks for confirmation.
- **Recover** interrupted work from **Needs attention**. Use **Retry collaboration** or **Resume saved work** when offered. Reopening history sends nothing. An interrupted call can still count against your budget.

## Data and usage

Quorum stores history on your Mac. A fresh clone has no access to another user’s reviews or logins. Live reviews send the brief, clarifications and shared context to the providers. Choosing a folder can include its top-level listing and README alongside selected files. Automatic Council omits attachments and private debate, but the approved text can quote them. Keep secrets out of briefs, source material and shared exports.

Quorum uses subscription allowance and blocks unsupported billing routes. A first pass takes seven calls. Revisions and Council use more. The planning workflow reads snapshots. It makes no edits to your project. Only **Start building** writes there, and only the plan file, when you ask for it. [Review budgets, storage and recovery](docs/reviews.md)

## Verify without live reviews

After the shared build, install the test browser and run the workspace checks.

```sh
PLAYWRIGHT_BROWSERS_PATH=.playwright npx playwright install chromium
npm test
npm run verify:zero-call
```

With the Mac runtime prepared, run `npm run app:verify`, then `npm run verify:council-scenarios:webkit`. Both use isolated test data. [Test coverage and limitations](docs/verification.md) · [Mac shell](desktop/Sources) · [Review engine](packages/service/src/planning-runner.ts) · [Provider adapters](packages/adapters/src)
