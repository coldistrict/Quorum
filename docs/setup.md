# Building Quorum and running Duet

Run commands from the repository root. Both front ends use the same [Preact interface](../packages/ui/src), [Node service](../packages/service/src) and [review contracts](../packages/contracts/src). Quorum adds a [Swift/AppKit host](../desktop/Sources) with its own WKWebView, menu commands, session management, notifications and service supervision.

## Before building

Use an Apple silicon Mac running macOS 14 or newer with Node.js 22, npm and Xcode Command Line Tools. Check `node -v`, `npm -v` and `xcrun swift --version`. The [build script](../tools/build-app.ts) targets arm64 and uses the macOS SDK, Swift, iconutil and codesign. Install the locked dependencies and compile the shared UI with `npm ci` and `npm run build`. Keep optional dependencies enabled for the platform-specific Claude runtime.

Provider logins are unnecessary for compilation or fixture tests. Dependency downloads require network access. Use a normal local checkout for development. The app bundle is a separate copy and does not follow later source edits.

## Prepare the Mac runtime

Once per fresh checkout, download the official [Node.js 22.22.2 arm64 archive](https://nodejs.org/dist/v22.22.2/) and check it against the [published SHA-256 list](https://nodejs.org/dist/v22.22.2/SHASUMS256.txt). The following command extracts only the executable and license into the ignored build directory. It does not change the system Node installation.

```sh
(
  set -eu
  runtime=artifacts/runtime/node/22.22.2
  archive=node-v22.22.2-darwin-arm64.tar.gz
  mkdir -p "$runtime"
  cd "$runtime"
  curl -fsSLO "https://nodejs.org/dist/v22.22.2/$archive"
  echo "db4b275b83736df67533529a18cc55de2549a8329ace6c7bcc68f8d22d3c9000  $archive" | shasum -a 256 -c -
  tar -xzf "$archive" --strip-components=1 \
    node-v22.22.2-darwin-arm64/bin/node node-v22.22.2-darwin-arm64/LICENSE
)
```

If the checksum fails, stop and check the download. The builder also checks the extracted binary against [pin-manifest.json](../pin-manifest.json), bundles the locked Claude SDK and CLI, and audits signatures, links and dependent libraries.

```sh
npm run app:build
open dist/Quorum.app
```

Open **Quorum → About Quorum** to see the build commit. This is an ad hoc signed, local build. There is no notarized installer. The repository does not distribute app bundles, provider executables or login material.

On first launch, **Start Empty** keeps Duet history separate. To share existing history, quit Duet and choose **Back Up and Open**. Quorum verifies a backup and opens that folder in place. Use only one writer at a time. See [history and recovery](reviews.md#history-and-recovery) before switching.

## Provider access

| Reviewer | Integration | What you need |
| --- | --- | --- |
| Codex | [Codex app-server](../packages/adapters/src/codex-client.ts) over standard input and output | ChatGPT installed at `/Applications/ChatGPT.app` with Codex CLI `0.180.0-alpha.5.1` or a compatible newer one, and a supported paid ChatGPT sign-in |
| Claude | [Claude Agent SDK](../packages/adapters/src/claude-adapter.ts) `0.3.358` and its bundled CLI `2.1.358` | A supported Claude subscription with Claude Code access. Signing in to Claude Desktop alone may leave the SDK signed out. |
| Gemini Neon | [Antigravity CLI](../packages/adapters/src/antigravity.ts) `1.6.4` for Darwin arm64 via ACP | Optional. Google AI Pro, the pinned signed `agy` executable and available Neon allowance |

Use **Quorum → Sign In to Codex…** and **Sign In to Claude…**. For Gemini, choose **Quorum → Choose Gemini Runtime…**, select the separately installed `agy` executable and use **Sign In to Gemini…**. The browser version looks for `artifacts/runtime/antigravity/1.6.4/agy`. If the matching version is unavailable, disable automatic Gemini review. [Council setup and checks](council.md#antigravity-requirements)

Use `npm run verify:pins` to compare the installed Codex version and generated schemas, bundled Claude CLI and SDK with the manifest. Vendor updates may break compatibility. A pin failure can block new reviews while leaving history readable.

ChatGPT updates Codex by itself, so Quorum accepts a newer Codex version than the tested one if all of these hold: the program is signed by OpenAI’s team, both generated interface schemas are identical to the tested ones, and it enables no feature that Quorum does not know. The diagnostics then name the version that was tested. In any other case it blocks new reviews. Claude and Gemini are still accepted only in the tested versions. The app checks model availability and effort before sending. A model or effort mismatch can stop a stage.

`npm run doctor -- --workspace .` queries provider metadata and catalogs from the checkout. It may connect to providers and read account status. It sends no review prompt and cannot verify a runtime chosen only in the Mac menu. Keep diagnostic output private. For a missing Claude login in Duet use `npm run login:claude`, then **Retry preflight**.

## Duet in the browser

After the shared build, start a planning session on loopback with the subscription-only setting.

```sh
npm start -- --open --subscription-only
```

Keep the terminal open. Press Control-C there to stop. Without `--open`, the service prints a private, single-use URL. Its fragment is exchanged for a session cookie and removed. Set `COLLAB_STATE_DIR` for a separate history and `COLLAB_PORT` to request a port.

[Open Duet.command](../Open%20Duet.command) also launches the browser version. It uses Duet’s default policy. On a history Quorum has adopted, Duet limits work to subscription-only planning. New reviews from the current interface require subscription allowance. On separate older histories, legacy clients can still use verified existing provider credits after subscription allowance runs out. Use the explicit flag above for subscription-only planning on a fresh history. Launching another window of an existing instance reuses that service.

[Verification and test commands](verification.md) · [Review guide](reviews.md) · [Back to Quorum](../README.md)
