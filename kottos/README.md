<!-- SPDX-License-Identifier: MPL-2.0 -->
# Nostreka Kottos — Clean Nostreka for Tests

Local helpers that verify an official Nostreka AI release and run clean copies of it for tests, with or without [Kottos](https://github.com/nostreka/kottos). Everything here needs only Linux x64, Node.js, `tar` and the system library `libatomic.so.1`, without private Nostreka infrastructure.

## Checking a change before its pull request (`kottos/check.mjs`)

One command chooses the scenarios for your change, runs them on a package that contains it and reports what stayed unverified.

```sh
npm --prefix kottos ci                                       # once, with Playwright's Chromium (see below)
npm ci --prefix client --ignore-scripts --include=optional   # once, for changes to the web UI
node kottos/check.mjs [--base origin/main] [--test FILE] [--artifacts DIR] [--uncovered mobile]
```

The change is everything that differs from the point where your branch left `--base`, with uncommitted and new files. Fetch the base first. `--source` checks another worktree.

- **Scenarios**: `RULES` in `kottos/check.mjs` maps files to areas and areas to S1–S5. Update them when you add a scenario. A file without a rule is reported as uncovered.
- **Variant**: `build_mode` in the report says what ran and `package` identifies it.
  - `overlay` puts a change of the web UI on the latest release, which is downloaded when `kottos/.release` is missing, or on the test package from an earlier check.
  - `full_package` builds `kottos/.test/nostreka-ai` when the change reaches further or `main` has moved on since the release. The next check of a web change can then use that package. `check.mjs` compares the built test package with the running copy and fails if another check replaced it.
  - `package` runs a finished package as it is, when only files in `kottos/` changed and the package has the same sources.
- **Coverage**: `covered_partial`, `uncovered` or `not_needed`, with the areas that no scenario reaches. Fixed scenarios only check basic flows and do not verify the change itself, so the report never claims full coverage. The files can't show whether a change of the web UI also belongs on the phone. Add `--uncovered mobile` when it does.
- **Another machine**: `--host user@host` builds a full package and starts the copy on a machine with Kottos, and leaves only the browser here. The build needs the tools from [BUILDING.md](../BUILDING.md#nostreka-ai-service) and `flock` there. Without them the package is built here and sent. When that machine cannot be reached, has another Kottos version or no free place, the check runs here and the report says so. When the connection is lost in the middle, the check ends as `error` and the unfinished scenarios as `not_run`.
- **Report**: `report.md`, ready to paste into the pull request, and `report.json`, next to the traces and screenshots of every scenario. One failed scenario doesn't stop the others. After an error or Ctrl+C the report says which ones did not finish, and whether cleanup succeeded. When the changed files can't be read, for example without the base commit, `coverage` is `null`.
- **Exit code**: `0` when every chosen scenario and the test of the change, if you gave one, passed or the product did not change, `2` when nothing covers the change, otherwise `1`.

### Checking whether evidence still applies

Run this again just before using a report, from the checkout being reviewed. It reads the inputs without executing the test or rewriting the report.

```sh
node kottos/check.mjs --freshness /path/to/report.json [--source DIR] [--base REF] [--test FILE]
```

The command prints JSON with `status` and `reasons`. Only `current` exits with 0. `stale` means inputs changed. `unknown` means the comparison could not be made, for example with an older report. Both require a new check. The original run also compares its inputs at the end and exits with 1 if it cannot confirm freshness. Keep artifacts outside the worktree or in an ignored directory.

- The comparison uses `head_commit`, the merge base `base_commit`, `local_sha256` for local edits, deletions and new non-ignored files, and `change_test.sha256` for the supplied test file. It reuses the saved base ref and test path unless overridden. Fetch the base first. The test digest does not cover external imports.
- Each copy records the package input manifest digest and any overlay digest. `package.test_revision` can be a synthetic commit, even for a clean checkout. Its `base_commit` is its parent. A reused package may predate the change. Compare the checkout with the top-level SHA values.
- `session_id` identifies a remote copy. `client_result` records what the runner sent to `close`. `cleanup_result` reports whether closing and removing the copy succeeded. Local standalone copies have no Kottos session or close declaration. For fixes, `change_test.before` has the other copy's details.
- Read `change_test` for the criterion and case results, `scenarios` for S1–S5, and `uncovered_areas` and `never_checked` for gaps. A current report with `client_result: pass` and no change test proves no assertion about the change. A narrow web viewport still runs Chromium, leaving native clients untested.

### Testing the change itself (`--test`)

The fixed scenarios can all pass while the change does nothing. Write a test for what the change is about and pass it with `--test`. Keep the file outside the worktree or in `test/`, so that it doesn't count as a changed product file.

```js
import assert from "node:assert/strict";
export const criterion = "With one task selected, the note says “1 task”.";
export const browser = { locale: "en-US", viewport: { width: 1280, height: 800 } }; // optional
export async function test({ page, openSpace, openSpaceArea }) {
  await openSpace(page, "Projekt Alfa");
  await openSpaceArea(page, "Tasks");
  // Act like a person, then assert what the criterion says.
  assert.equal(await page.getByRole("status").textContent(), "1 task");
}
```

- **A fix** exports `test`. It runs on a copy with the change and on a copy of the commit where the branch left `--base`. The fix is `verified` only when the test fails there and passes with the change. A bug that your own branch brought in needs the commit before the fix as `--base`.
- **A new feature** exports `positive` and `negative` instead: what must happen, and what must not. Write the criterion down, for example in the task, before you implement it. Both run on the copy with the change, one after the other, and share its data.
- **What a test gets**: a signed-in `page`, `origin`, `signal` and the helpers of `kottos/playwright.mjs`. Both Spaces have the content described [below](#running-a-clean-nostreka-kottosnostrekamjs). It runs before the scenarios on the same copy, so leave their documents and tasks as they are and work on your own.
- **Failed or broken off**: only an error of `node:assert` counts as `failed`. A missing element, a timeout or a crash is an `error` and proves nothing, also on the copy without the change. When the bug is that something is missing, wait for the page to be ready and then assert.
- **Result**: `change_test` in `report.json` is `verified`, `failed`, `not_reproduced` (it also passes without the fix), `error`, `interrupted`, `not_run` or `not_provided`. Only `verified` counts. Anything else makes the check end with `1`, also when S1–S5 passed, except `not_provided`, where the report says that the change itself was not verified.
- **Evidence**: the test file, a trace and a screenshot of every run (`change-before-trace.zip`, `change-after.png` and so on). `change_test.before` describes the copy without the change. It works with every variant above and with `--host`.

It does not replace CI. Without `--host` it starts copies without Kottos. To run chosen scenarios through a local Kottos, use [`conversation.mjs`](#automated-scenarios-kottosconversationmjs).

### What every check leaves behind (`kottos/trials.mjs`)

`check.mjs` records each run in `~/.local/state/nostreka-trials`, or in the directory that `NOSTREKA_TRIALS` names, so the record stays when the worktree and the temporary artifacts are gone. A record is written at the start, so a killed run is there as `unfinished`. Nothing is sent anywhere, and an error of the journal never fails a check.

- **A run** keeps its report, the test of the change, the branch, both times and, with uncommitted files, a local commit that names them. Traces and screenshots stay only in the artifacts directory.
- **New fields in `report.json`**: `cache.image` is `hit` when the image was on the other machine before the start, and `miss` when it had to be sent. `cache.build` is `reused`, `warm` or `cold`. `queue_sec.build_lock` is the time spent waiting for another build, and `timings_sec.build` includes it. `queue_sec.session_slot` is `0` for a copy on another machine, because Kottos refuses at once when it is full. `stage` says how far the check got: `package`, `build`, `start`, `connection`, `tests` or `finished`. `timings_sec` also has `cleanup`. `null` means that nothing was measured.
- **Sessions**: after a check with `--host`, the finished sessions of that machine are saved too, also those that somebody opened by hand. Kottos deletes them after its retention time.

## Reporting on a series of changes (`kottos/series.mjs`)

Joins the journal with the pull requests on GitHub and counts what the trials cost. It needs `gh`, signed in, and `ntsk` for `--tasks`.

```sh
node kottos/series.mjs report --since 2026-12-30T11:58:00Z [--until TIME] [--limit 20] [--repository owner/name] [--tasks PROJECT]... [--out DIR]
node kottos/series.mjs import [--host user@host | --local] [--reports DIR]...
node kottos/series.mjs correct corrections.json
```

- **Which changes**: the first `--limit` pull requests opened since `--since` that change a product file in `client/`, `web/`, `tet/`, `host/` or `shared/`, also rejected and untested ones. The report lists the skipped pull requests and the attempts that belong to none of the changes.
- **Import**: `import` can run again at any time. A report counts once wherever its copies are, and a check and its sessions are one attempt. An older report without a session ID is matched by package and time. When two sessions fit, the report is listed and not counted. Use `--reports` for reports from another computer.
- **Final revision**: `exact` when the product files are those of the last commit, `equivalent` when only product files outside the pull request differ, `older` when its own files changed later, and `none` when the revision is unknown. Only a test of the change that is `verified` on an `exact` or `equivalent` revision shows that the change works.
- **Attempts**: an attempt goes to the pull request of its branch, or of its commit when only one fits. When several fit, it is listed and waits for a correction with `pull`. A change counts as tried only when a copy started, and a client as checked only when a test ran.
- **Times**: a fix has two copies in one attempt, and each has its own build, wait and start. The build time in the series leaves out the wait for another build. Where that wait was not measured, it is still included and `waiting_sec` shows the gap.
- **Repeats**: each repeated attempt has one reason, from new product files (`agent`) to the same files after a failure (`flake_candidates`). A candidate becomes a false alarm only when somebody names the cause in a correction. Different kinds are never added up.
- **People**: with `--tasks` the report finds in the history of the tasks who was asked to accept or to do something, on which client and what came of it. It keeps a link, never the text. Name every Tasks project whose tasks deliver to the repository. Requests made only in a conversation are not seen.
- **Three different answers**: `no_request` means that no request was found, `unknown` that somebody was asked or the sources are missing, and `confirmed_zero` that the person said they tried nothing. Accepting a task does not prove a trial. Sums name the number of missing values.
- **Without a manual check**: `confirmed` needs a confirmed zero and `escaped_regression: 0`. `regression_unknown` counts the confirmed zeros where the second is not known. `at_most` adds every change that could still turn out that way.
- **Late defects**: returns marked as a regression and merged reverts within 72 hours after the release reached that client. A computer where a release tool installs counts as the client `computer`, whatever its name. Until that time is over the number is `null`. `late_defect_signals` also lists earlier and later ones with `late: false`. A regression found between the merge and the release leaves `escaped_regression` unknown until a correction settles it.

People answer once for the whole series instead of after each pull request. Put what they said in one file. `null` takes a value back, and nothing is saved when one entry is wrong.

```json
{
  "changes": {
    "861": { "rounds": 0 },
    "867": { "rounds": 1, "minutes": 4, "minutes_kind": "measured", "client": "phone", "reason": "The phone was not tested.", "result": "passed", "source": "link to the answer" }
  },
  "attempts": { "ses_3990060976be": { "cause": "infra", "note": "The runner was restarted." } }
}
```

`reason` says why the person tried it and `result` (`passed`, `failed`) how the last round ended, also when nobody had asked. A change also takes `why_not_needed` (`change_test`, `other_evidence`, `nobody_checked`), `late_defects`, `escaped_regression`, `maintenance_human_min`, `maintenance_agent_min` and `note`. An attempt takes `cause` (`product`, `test`, `flake`, `infra`), `pull` with the number of its pull request, and `note`.

## Running UI scenarios in GitHub Actions (`kottos/ci-ui.mjs`)

The `ui-tests` job in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs all five scenarios (`S1`–`S5`) against the `nostreka-ai` package built by `linux-x64` on GitHub-hosted `ubuntu-latest` runners, with read-only permissions, no secrets and no access to private infrastructure, so external pull requests run safely without secrets.

- **Non-blocking, but visible**: the job is initially non-blocking while duration, false alarms and flakiness are observed. Any failure, setup error or skipped scenario writes a Markdown report to the job summary (`$GITHUB_STEP_SUMMARY`), emits `::error::` workflow annotations and uploads the `kottos-ui-report` artifact (`report.json`, `report.md`, Playwright traces, screenshots and failed retry attempts under `attempts/`).
- **No silent skips**: `--require-all` treats missing Playwright/Chromium or any omitted/unfinished scenario as a failure (`exit 1`), never green.
- **Timing and flakiness**: `--retries 1` retries a failed scenario once, records per-scenario and total durations in `report.json`, preserves attempt-1 traces when a retry succeeds and flags flaky passes with a `::warning::` annotation.

You can run the same command locally against a release or test package:

```sh
node kottos/ci-ui.mjs --package kottos/.release/nostreka-ai --artifacts /tmp/kottos-ui-report [--retries 1]
```

## Running a clean Nostreka (`kottos/nostreka.mjs`)

Download, verify and unpack a release once. `kottos/.release` is ignored by Git and is where the commands below look for it.

```sh
node kottos/release.mjs prepare --out kottos/.release --latest
node kottos/release.mjs unpack --release kottos/.release
```

Start a copy with a new data directory. Start another one with its own directory to compare two copies.

```sh
node kottos/nostreka.mjs run --data /path/to/new-dir [--port PORT] [--overlay /path/to/worktree] [--provider controlled|none] [--provider-config FILE]
```

Or let Kottos provide the directory, the port and the isolation. Keep its state directory outside the repository, as it is by default.

```sh
kottos open kottos/kottos.profile.json --json
kottos open kottos/kottos.profile.json --overlay . --json
```

### Replacing the web UI from a local worktree (`--overlay`)

Passing `--overlay <worktree>` (or `KOTTOS_OVERLAY`, set by `kottos open ... --overlay .`) builds the web UI assets (`client/view/`, `client/t3/` UI components, `client/browser-page.mjs`, `client/link-page.mjs`, `web/page/` and brand SVGs) from the local worktree into the session's data directory and serves them on top of the untouched unpacked release.

- **Original release preserved**: `kottos/.release/nostreka-ai` is never modified; clean and overlaid copies run side-by-side against the same unpacked release.
- **Hash registration**: the deterministic SHA-256 of the built web bundle is recorded in `instance.json` (`overlay.sha256`), printed on stdout, and saved to `overlay-manifest.json` in `KOTTOS_ARTIFACTS` when running under Kottos. Bundled UI inputs that are not listed in the release's `inputs.sha256` (such as `overlay/src/zen/tabs/nostreka-tet.css` and `overlay/src/zen/urlbar/NostrekaTetAvatar.sys.mjs`) are recorded in `unverified_files` so evidence never implies they matched the release.
- **Private files excluded**: dotfiles (`.env`, `.ntsk.toml`, ...), secret/token/key/local patterns, disallowed file extensions under `web/page/`, and symlinks escaping the worktree are excluded from the bundle.
- **Full build detection**: before starting, the worktree is checked against the unpacked release's `inputs.sha256`. Any change outside the supported web UI layer (for example `host/`, `tet/`, `shared/`, `web/*.mjs`, `client/*.mjs`, `client/t3/*.mjs`, `client/package*.json`, or desktop-only `client/view/file.*`) fails immediately and reports that a [full build](#testing-changes-outside-the-web-ui-kottospackagemjs) is required instead of appearing to succeed.
- **Prerequisites**: `client/node_modules` must be installed in the overlay worktree (`npm ci --prefix client --ignore-scripts --include=optional`).

You can also build and verify an overlay bundle standalone and pass the resulting bundle directory to `--overlay`:

```sh
node kottos/overlay.mjs build --source . --out /path/to/overlay-bundle [--package kottos/.release/nostreka-ai]
node kottos/overlay.mjs verify --bundle /path/to/overlay-bundle [--package kottos/.release/nostreka-ai]
```

Both run `serve` and `web` from the official image with the layout of its `/data`, and pass on none of your environment, sign-ins or pairings. The copy contains two Spaces, `Projekt Alfa` and `Projekt Alfa-bis`, each with its own Tasks project, a task and a document `notatki.md`. By default, `run` also wires a local controlled model provider (`kottos/provider.mjs`) into the copy's `PATH` so both Seszat and Tet run deterministically without network calls or Inference; pass `--provider none` to start without a model provider. The web port opens only when the fixtures and provider are ready, usually within ten seconds, so `/healthz` also tells that the copy is ready to test. `run` prints the address, provider metadata and Space IDs as one line of JSON and saves them as `instance.json` in the data directory.

### Approving a browser

Open the address, choose **Request access** and approve the ID that the page shows, just like on any other host. The data directory of a Kottos session is its `volume_dir`.

```sh
node kottos/nostreka.mjs web --data /path/to/new-dir list
node kottos/nostreka.mjs web --data /path/to/new-dir approve ID
```

A copy knows only the requests made to it. An ID from another copy is refused.

### Stopping and cleaning up

Press Ctrl+C, or run `kottos close <session>`. Every process of the copy ends, also when you interrupt it while it starts. Kottos removes the data. Without Kottos the directory stays for you to inspect and delete, and `run` refuses a directory that is not empty. After `kill -9` without Kottos, end the remaining processes yourself.

### Testing changes outside the web UI (`kottos/package.mjs`)

A change to Tet, the Rust host, shared modules or dependencies needs a complete package. Build one from the worktree and run the same copy and tests on it as on a release.

```sh
node kottos/package.mjs build [--source /path/to/worktree] [--out /path/to/nostreka-ai]
node kottos/nostreka.mjs run --data /path/to/new-dir --package kottos/.test/nostreka-ai
kottos open kottos/kottos.test.profile.json --json
```

It needs the tools from [BUILDING.md](../BUILDING.md#nostreka-ai-service) and `flock`. The result goes to `kottos/.test/nostreka-ai`, which Git ignores, unless you pass `--out`. The Kottos profile runs the package from there. Engine packages come from the cache that checkouts share, and [`SESZAT_INPUTS`](../BUILDING.md#share-inputs-across-local-checkouts) shares the downloads too. The compiled host stays in `build/kottos` of the worktree, so later builds are faster than the first one.

- **Sources**: the build runs [`build-seszat.sh`](../build-seszat.sh) on a snapshot of the worktree. The snapshot includes uncommitted and new files, but none that Git ignores. You can keep editing while it builds.
- **Identity**: the snapshot is a local commit that no branch points to, so the package has a revision of its own and `git show <revision>` opens exactly its sources. The same sources on the same base commit always get the same revision. `test-package.json` in the package records the revision, the base commit, the changed files, the hash of `inputs.sha256` and the pinned Seszat and Tasks. `instance.json`, the output of `run` and `KOTTOS_ARTIFACTS` repeat it.
- **Never a release**: the package has no build number or update key and `release.json` is `null`, also when the environment has the settings of a release job. It does not update itself. The command makes no archive and publishes nothing.
- **Errors and interruption**: the new package replaces the previous one only when it is complete. After an error or Ctrl+C, its processes and temporary files are gone and the previous package stays. Stop the copies that use a package before you build it again.

### Controlled model provider (`kottos/provider.mjs`)

`kottos/provider.mjs` implements the Codex CLI (`--version`, `mcp list --json`, `exec`) and `codex app-server` JSON-RPC 2.0 protocol over stdio, so an unmodified packaged Nostreka AI release uses it for both Seszat threads and Tet without dev-only Replay or external Inference calls.

Each turn can be controlled in two ways:

1. **Prompt directives** (highest priority):
   - `[kottos:reply text="Pong S1-001" chunks=4 delay=20]` — streams deterministic text across `chunks` deltas.
   - `[kottos:stream chunks=15 delay=200]` — streams paragraph-delimited `CHUNK-01`…`CHUNK-15` deltas so Seszat's paragraph streaming flushes live before completion; add `leakAfterInterrupt=2` to simulate late deltas after `turn/interrupt`.
   - `[kottos:error message="Simulated failure" after=0]` — emits a non-retriable protocol error (`error` notification + `turn/completed` with `status: "failed"`), either immediately or after `after` chunks.
2. **Dynamic config file** (`<data>/provider-config.json` or `--provider-config <file>`), re-read on each turn, supporting default options and `rules: [{ match, mode, chunks, delayMs, failAfter, errorMessage, leakAfterInterrupt, text }]`.

Sanitized turn lifecycle events (without secrets) are written to `<data>/provider-events.jsonl`.

### Automated scenarios (`kottos/conversation.mjs`)

Playwright scenarios **S1** (create thread in `Projekt Alfa`, send `Ping S1-001`, verify streamed `Pong S1-001` and history after `page.reload()`) and **S2** (start slow stream `Długa odpowiedź S2-A`, click `Stop` mid-stream, assert no post-stop growth for 1.5 s, send `Krótka odpowiedź S2-B`, verify order before and after `page.reload()`) run against a clean packaged Nostreka with or without Kottos and always save Playwright traces (`s1-trace.zip`, `s2-trace.zip`) and screenshots (`s1-after-reload.png`, `s2-after-reload.png`), including on failure.

The same command runs the scenarios for Spaces and the web UI from `kottos/spaces.mjs`, with the same evidence:

- **S3** switches between the similarly named `Projekt Alfa` and `Projekt Alfa-bis`, also before the previous Space has loaded. Threads, tasks, files and the documents with the same name must never mix.
- **S4** edits and saves `notatki.md`, reloads the page and opens it again. The edit must be there and the document of the other Space must stay as it was.
- **S5** creates a task at 390×844. The form's button must be on the screen, uncovered and working, and the task must stay after a reload. This covers the responsive web app, not the native mobile app.

S3 to S5 also fail when the page reports an error. Choose scenarios with `--scenario s3,s5`. Pass `--overlay /path/to/worktree` to run them on the web UI of a worktree.

Install Playwright once (or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to an existing Chromium binary):

```sh
npm --prefix kottos ci
npx --prefix kottos playwright install chromium
```

Run standalone (without Kottos):

```sh
node kottos/conversation.mjs --artifacts /tmp/kottos-n05
```

Run through Kottos (opens a session from `kottos/kottos.profile.json`, or from `kottos/kottos.test.profile.json` / a generated profile when `--package` points elsewhere, runs the scenarios, and attaches traces and screenshots on `kottos close`):

```sh
node kottos/conversation.mjs --with-kottos [--package /path/to/nostreka-ai] --artifacts /tmp/kottos-n05
```

Run on another machine that has Kottos, over SSH. Both sides need the same Kottos version with `--host`. The browser stays on yours:

```sh
node kottos/conversation.mjs --host user@host --artifacts /tmp/release                 # the host's nostreka@latest
node kottos/conversation.mjs --host user@host --overlay . --artifacts /tmp/fix         # with the web UI of this worktree
node kottos/conversation.mjs --host user@host --package kottos/.test/nostreka-ai --artifacts /tmp/full
```

Every run has its own copy and data, so you can start them at the same time. Only the built web UI travels for `--overlay`, and it must fit the release that is `latest` on the host. `--package` sends the whole package as an image that no channel points to. `kottos image gc --host user@host` removes it when nothing uses it.

To run your own test before and after a fix, use [`check.mjs --test`](#testing-the-change-itself---test). To work with both copies by hand, open them with `openHostSession` from `kottos/conversation.mjs` and pass each result to `approveBrowserSession` from `kottos/playwright.mjs`. `--host user@host --session ID` runs the scenarios on a copy that is already open and leaves it running.

Or attach to an already-open local Kottos session:

```sh
node kottos/conversation.mjs --origin http://127.0.0.1:PORT --data /path/to/volume_dir --artifacts /tmp/kottos-n05
```

Inspect a saved trace:

```sh
npx --prefix kottos playwright show-trace /tmp/kottos-n05/s1-trace.zip
```

### Tests

```sh
NOSTREKA_AI_PACKAGE="$PWD/kottos/.release/nostreka-ai" node --test \
  test/kottos-release.test.mjs \
  test/kottos-nostreka.test.mjs \
  test/kottos-provider.test.mjs \
  test/kottos-overlay.test.mjs \
  test/kottos-package.test.mjs \
  test/kottos-conversation.test.mjs \
  test/kottos-spaces.test.mjs \
  test/kottos-check.test.mjs \
  test/kottos-series.test.mjs \
  test/kottos-ci-ui.test.mjs
```

Set `KOTTOS_BIN` (or have `kottos` in `PATH`) to also run the Kottos integration test in `test/kottos-conversation.test.mjs`. Browser tests in `test/kottos-conversation.test.mjs`, `test/kottos-spaces.test.mjs` and `test/kottos-check.test.mjs` skip cleanly when Playwright or Chromium is not installed. `test/kottos-spaces.test.mjs` also breaks the product source on purpose, once for each scenario, and checks that the scenario fails. It needs `client/node_modules`, like `--overlay`.

Set `NOSTREKA_AI_PACKAGE` to `kottos/.test/nostreka-ai` to run them on a test package. In CI, the `linux-x64` job runs the non-browser `node --test` suites in these files against the package it has just built (skipping the Playwright tests in those files because Chromium is not installed there), while the separate `ui-tests` job runs all five browser scenarios (`S1`–`S5`) through [`kottos/ci-ui.mjs`](#running-ui-scenarios-in-github-actions-kottosci-uimjs).

### Building on another machine (`kottos/host-build.mjs`)

`check.mjs --host` and `openHostSession({ host, build: "/path/to/worktree" })` build the package on the machine that runs it. The worktree travels as a Git commit with its uncommitted and new files, but without anything that Git ignores, and later builds send only the difference. The same sources are built once. The compiled host and the downloads stay in `~/.cache/nostreka-build` of the account there.

The build runs code from the worktree with the rights of that account, outside the Kottos sandbox. Use an account that holds nothing else. When the connection is lost or you press Ctrl+C, the build there stops and removes its files.

## Keeping the last two working releases (`kottos/promote.mjs`)

Use a Kottos CLI with `image promote --if-latest` on your PATH (or set `KOTTOS_BIN`). All commands must use the same Kottos state directory. For an isolated trial, set `KOTTOS_STATE_DIR` to a new directory outside the checkout. Set `KOTTOS_HOST=user@host` to keep the releases of another machine.

```sh
node kottos/release.mjs prepare --out /path/to/candidate --latest
node kottos/promote.mjs --release /path/to/candidate
kottos image list nostreka --json
kottos open nostreka@latest --json
# After a second successful promotion:
kottos open nostreka@previous --json
```

Use a separate candidate directory for each concurrent preparation. To try a specific release, replace `--latest` with `--tag <tag>`. Close each copy you open with `kottos close <session-id>`. The original local commands above still work without Kottos.

Promotion verifies the signed manifest and OCI archive again, unpacks a private copy, checks the embedded build and commit, then opens the exact image by ID. The profile waits for a seeded copy to pass `/healthz`. Only then does Kottos atomically move the old `latest` to `previous` and select the new image. Running copies keep their image and data.

`node kottos/promote.mjs --latest` follows the published releases instead. It reads the signed feed, and downloads, tests and promotes a release only when its build is newer than `latest`. Run it on a timer. After an error the last good release stays and the next run tries again.

The signed build number determines order. If another promotion wins the race, the command compares again. An older build or a repeat returns `promoted: false`. A conflicting image for the current build fails. A failed check or cancellation before promotion leaves both channels unchanged. The command closes its probe and removes its temporary files. The input directory stays yours. Unpromoted images and older releases remain subject to Kottos image garbage collection.

## Fetching and verifying a Nostreka AI release (`kottos/release.mjs`)

`kottos/release.mjs` reuses the Ed25519 manifest verification from [`ai-release.mjs`](../ai-release.mjs) and verifies the Linux `amd64` OCI image archive before staging it for local test runs.

### Commands

Prepare (fetch, verify, and atomically stage) the latest published release:

```sh
node kottos/release.mjs prepare --out /path/to/release-dir --latest
```

Prepare a specific release tag and assert an exact source commit:

```sh
node kottos/release.mjs prepare \
  --out /path/to/release-dir \
  --tag ai-v0.1.0-alpha.151 \
  --expected-commit <40-char-sha>
```

Verify an already-downloaded manifest and OCI archive offline:

```sh
node kottos/release.mjs verify \
  --manifest /path/to/nostreka-ai.json \
  --oci /path/to/nostreka-ai-linux-amd64.oci.tar.gz \
  [--tag ai-v0.1.0-alpha.151] \
  [--expected-commit <40-char-sha>]
```

By default, verification uses [`updates/nostreka-ai.pub.pem`](../updates/nostreka-ai.pub.pem). Pass `--key <pem>` to override it in isolated tests.

Unpack the application from the OCI image of a prepared release into `<release-dir>/nostreka-ai`. This verifies the release again and replaces an application from another one. Stop the copies that use it first.

```sh
node kottos/release.mjs unpack --release /path/to/release-dir [--key <pem>]
```

### What is verified

A release is accepted only when every check passes:

1. **Signed manifest (`ai-release.mjs`)** — valid Ed25519 signature, origin, tag, build number, and asset/source schema.
2. **Source identifiers** — non-null 40-character `commit` for `nostreka/nostreka`, matching `nostreka-ai-<commit>-source.tar` entry in `assets`, and pinned `seszat` and `tasks` entries in `sources` with 40-character commits and checksums.
3. **OCI archive digest** — SHA-256 of `nostreka-ai-linux-amd64.oci.tar.gz` matches `assets["nostreka-ai-linux-amd64.oci.tar.gz"]` from the signed manifest.
4. **OCI Linux `amd64` layout and commit binding** — `oci-layout` (`1.0.0`), `index.json`, manifest and config blob digests/sizes, presence of all declared layer blobs, `os=linux` + `architecture=amd64`, and `org.opencontainers.image.revision` (plus any index ref/image name annotations) matching the manifest commit.

### Output and cleanup

On success, `prepare` atomically commits `nostreka-ai.json`, `nostreka-ai-linux-amd64.oci.tar.gz`, and `verified-release.json` into `--out` and prints the verified JSON summary to stdout, including exact digests:

- `oci.archive_sha256` / `oci.archive_digest`
- `oci.manifest_digest`
- `oci.config_digest`
- `oci.image_revision`
- `sources.seszat` and `sources.tasks`

On any verification failure or signal (`SIGINT`, `SIGTERM`, `SIGHUP`), staging files under `.kottos-staging-*` are removed and `--out` is left unchanged. Re-running `prepare` against an `--out` directory that already contains the matching verified OCI archive skips re-downloading it while still running full verification.

## Real agent smoke test

Run this separately from CI and the controlled provider suite. Use a clean Linux test
environment with only loopback access and a relay to a metered test gateway. The gateway
must enforce a single test, an allowed model, the daily call limit including retries,
and no paid fallback. Supply only the Claude executable and the SDK directory containing
`node_modules/@anthropic-ai/claude-agent-sdk` separately from the release. Never copy a
signed-in profile. Inject `ANTHROPIC_BASE_URL` (HTTP on 127.0.0.1) and
`ANTHROPIC_API_KEY` at launch. A relay that adds the credential outside the sandbox
can use a dummy key inside.

```sh
node kottos/real-agents.mjs /path/to/nostreka-ai /path/to/claude /path/to/sdk "$TEST_MODEL"
```

Seszat must write a fresh random value to a file. Tet must return a different random
value in a completed reply in the first fictional Space. The command prints only the
build, stage and check results. It exits nonzero on failure, interruption or timeout
(three minutes) and removes the temporary profile. Keep only the summary and gateway
counters. Close the relay and release the gateway session even on failure.

With the relay stopped, run the ordinary suite and check that the call count stays flat:

```sh
NOSTREKA_AI_PACKAGE=/path/to/nostreka-ai node --test test/kottos-provider.test.mjs
```

## Replaying file deliveries (`kottos/deliveries.mjs`)

Replays synthetic conversations about files with real models and counts what the person really received. Run it before and after a change to agent instructions or file tools and compare the two reports.

```sh
node kottos/deliveries.mjs --setup /private/setup.json --out /path/to/report --attempts 3 [--family NAME] [--scenario NAME] [--rules DIR] [--package DIR]
```

Every model family gets its own clean copy, and every attempt with Tet another one. All of them are deleted at the end. Add `--keep` to look at one afterwards. The model calls count against your subscription. A full run with three attempts takes several minutes, so leave it in the background.

- **Scenarios** are in `kottos/deliveries/scenarios.mjs`: ten deliveries of five documents (`racks`), `two-pdfs`, `variants`, an edit after `/compact` (`compaction`), a result beside a file that should stay a link (`local-link`) and work that Tet delegates (`tet`). Agents get the command `make-table`, so a replay does not measure typesetting.
- **Judging** reads the files, not the agent's words. Documents are recognized by product codes in their contents. Install `pdftotext` so it can also read PDFs with embedded fonts. The report counts results that exist only as a local path, revisions that became separate documents, revisions of the wrong document, repeated deliveries and local links beside a delivered file. It also says whether a file that should only be linked was linked or published. A turn that failed or a compaction that was not confirmed leaves the attempt out of these counts, with the reason in `report.json`.
- **Second device**: at the end the work folders of the conversation, or of the agents Tet delegated to, are deleted. If that fails, the attempt is reported as not checked. A new browser session is approved, opens the conversation and downloads every delivered file through the web app. This does not cover the native mobile app.
- **Rules**: `--rules` saves every `.md` file of a directory as the owner's instruction in the copy, to compare the defaults with a personal overlay. Harness-specific rules need a directory of their own.
- **Report**: `report.md` has one row per family and scenario. `report.json` names every file and what became of it.

The setup file stays outside the repository because it describes your providers:

```json
{
  "path": ["/usr/local/bin"],
  "env": {},
  "files": [{ "from": "/path/to/host/claude", "to": "host/claude" }],
  "providers": { "claudeAgent": { "driver": "claudeAgent", "config": { "binaryPath": "/path/to/claude" } } },
  "families": { "anthropic": { "provider": "claudeAgent", "model": "MODEL", "options": { "effort": "medium" } } }
}
```

`providers` takes the same entries as `providerInstances` in Seszat's `settings.json`. `files` copies programs or sign-ins into the copy's data directory, or links them with `"link": true`. Claude needs the SDK that `nostreka-ai claude-sdk` installs.
