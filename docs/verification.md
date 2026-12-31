# Verifying Quorum

The commands below exercise review behavior without submitting a live prompt. Use an Apple silicon Mac, an unlocked graphical session and the [build prerequisites](setup.md). Run from the repository root. The Mac suites open and close temporary test windows. They use isolated histories, a test bundle identifier and simulated providers.

## Shared service and interface

```sh
npm ci
npm run build
PLAYWRIGHT_BROWSERS_PATH=.playwright npx playwright install chromium
npm test
npm run verify:zero-call
```

The workspace suite covers planning, limits, recovery, history, provider adapters, UI state and accessibility. The [structural audit](../tools/verify-zero-call.ts) checks where production code can start provider calls and rejects forbidden billing methods. It does not measure what a provider bills.

Three additional compatibility tests rely on exact, historical canary receipts with local identifiers. They are skipped when those files are absent. A clean checkout still tests the two allowed historical digests, evidence ordering, tampering and missing claims with synthetic inputs. The [byte-count fixture](../packages/service/test/fixtures/v13-final-e2e-recorded.json) uses length-preserving replacements for paths and identifiers. No private receipt or new live call is needed.

For the browser workflows, run the following after the shared build.

```sh
npm run verify:everyday
npm run verify:planning-ui
npm run verify:projects
npm run verify:debate
npm run verify:ui-regressions
npm run verify:council
npm run verify:council-scenarios
```

`verify:everyday` walks through reviewing a document, a full plan, an unattended review, the save folder, remembered choices and **Start building**, with simulated providers.

## Packaged Mac app

[Prepare the bundled Node runtime](setup.md#prepare-the-mac-runtime) first. Run these in order. The first command builds both the locally signed app and a separate automation build under `dist/test/`. The automation interface is absent from the normal executable.

```sh
npm run app:verify
npm run verify:council-scenarios:webkit
npm run app:measure
```

The [desktop checks](../tools/verify-desktop.ts) cover signing, launch outside the checkout, origin restrictions, simulated sign-in, backup and adoption, queueing, cancellation, service and WebKit crashes, process cleanup, notifications and sleep. The [Council scenarios](../tools/council-scenarios.ts) run in Chromium and in the app’s WKWebView. They cover two same-named projects, restarts between cases, dissent, an interrupted review, unavailable quota, duplicate findings and opt-out.

The [measurement tool](../tools/measure-desktop.ts) uses synthetic history and stand-in processes. It times 20 launches against 100 saved tasks and tracks memory and cancellation latency. It writes local results under `artifacts/verification/`. Live provider memory use, long-running review performance and model quality require separate evaluation.

## What was exercised

For the optional time limit, [controlled-clock tests](../packages/service/test/review-clock.test.ts) exercise 125-minute initial calls and 96 minutes of Council work through automatic and preview-approved paths. They check time carried into Council, expiry during a silent call, user input, cancellation, subscription resets, queue release and replay after interruption. [Earlier deadline tests](../packages/service/test/council-timing.test.ts) cover version 1 and 2 history.

A separate subscription-only check used isolated histories with the packaged service and browser composer. Eleven short live reviews reached agreement, including three automatic Gemini High critiques. Two more checks stopped one live call and cancelled a review. Each had one active provider. A preliminary probe that assumed parallel dispatch was excluded and replaced with a fresh prompt. These checks establish that the provider paths worked. Long durations, outages, sleep and expiry were tested with controlled timing.

In the December 2026 source check on Apple silicon, the production build, [runtime pins](../pin-manifest.json), dispatch audit, workspace tests and six Chromium suites passed. All 33 packaged checks passed. Each browser engine passed 23 Council scenarios with zero live model starts. Duet also opened with a temporary history and exchanged its single-use link. No review was submitted to a provider.

The [screenshots](images) show the packaged Mac test window and its real review interface. The service used synthetic provider responses and a disposable SQLite history. The migration example illustrates how the review changes a plan. It is not a measured provider result.

Earlier Duet runs used real provider sessions. The [project checks](duet-workspace.md) document a two-provider review and native session reopening. Later synthetic briefs exercised live Gemini critique and reconsideration in Duet. In an eight-case comparison, all three approaches (two Council variants and a second Codex and Claude review) corrected the same three seeded errors and raised no false alarms on the five controls.

A later test planted 24 mistakes in copies of six real plans and had each model review every copy with and without a checklist, 48 live calls in all. One Codex and one Claude review together found 20.5 of the 24 on average, two Claude reviews found 20 and two Codex reviews found 18, so it did not show that two models find more than Claude used twice. The checklist halved false alarms without missing more, and reviews of your own document use it. The [test tool](../tools/planted-mistakes.ts) enforces its call limit and hides the model from the raters.

Live runs followed in Duet, on subscriptions and with separate histories. Two asked for a full plan with nobody there to answer, in 10 and 7 calls. One reviewed a Markdown plan in 5 calls. Another took a full plan through a Deep review in 9 calls and an automatic Gemini review in 7. Gemini found five gaps in a plan that Codex and Claude had both approved, three of them material, and accepted all five corrections. That finished plan was then reviewed again as a person's own document, in 5 calls. The packaged Mac app was tested with simulated providers only.

These observations do not establish an accuracy advantage, current account eligibility or how much memory an extended live Mac review uses.

[Setup](setup.md) · [Review guide](reviews.md) · [Quorum](../README.md)
