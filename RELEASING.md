<!-- SPDX-License-Identifier: MPL-2.0 -->
# Releasing Nostreka

`nostreka-ai` and the desktop browser release independently on GitHub. Everyday
CI uses no secrets; AI release signing runs only in the protected `release`
environment on `main`. `./release.sh` builds, notarizes and signs the browser on
its own Linux and Apple silicon machines.

Where a release tool runs sections 2 and 3 on a schedule, they describe what it does. Follow them by hand only
when that tool cannot, and never next to it. Publishing a new [Browser runtime](#browser-runtime-for-remote-tabs)
is always a step of its own.

## GitHub configuration

- Repository variable `vars.NOSTREKA_AI_UPDATE_KEY_B64` — base64 Ed25519 SPKI
  public key PEM embedded into `main` builds of `nostreka-ai`.
- Environment `release` (`main` only) secret
  `secrets.NOSTREKA_AI_SIGNING_KEY_B64` — base64 Ed25519 PKCS#8 private key PEM
  matching `NOSTREKA_AI_UPDATE_KEY_B64`.

## 1. Everyday CI (`.github/workflows/ci.yml`)

Runs on `pull_request` and `push` to `main` (`contents: read`, no secrets) as
two parallel jobs — `linux-x64` (`ubuntu-latest`) and `darwin-arm64`
(`macos-15`) — with Rust, pnpm/npm and Docker layer caches. A newer push to a PR
cancels its superseded run; every push to `main` runs to completion, so each
`main` commit keeps the green run that releases require. Each job tests and builds the native Rust
host binaries, packages `--package` and `--client` for its platform and runs
native startup and SDK smoke checks. `linux-x64` also runs `./build.sh
--prepare`, `./build-seszat.sh --smoke`, `*.test.{mjs,js}` if present, and a
`Dockerfile.ai` build from the exact verified `nostreka-ai-linux-x64.tar.gz`
(`AI_SHA256` + `org.opencontainers.image.revision=$GITHUB_SHA`) with a
read-only isolated container smoke check. On `push` to `main`, both jobs embed
`NOSTREKA_AI_UPDATE_KEY` and `NOSTREKA_AI_BUILD=$GITHUB_RUN_NUMBER`, `linux-x64`
exports `nostreka-ai-linux-amd64.oci.tar.gz` (checking `oci-layout` and
`index.json`), packages `python3 sources.py --ai`, and the two jobs upload
`nostreka-ai-linux` and `nostreka-ai-darwin`. Packaging reads the engine's
migration head from the migration list in the bundled `@seszat/server` and
fails when it cannot find exactly one. Signed builds record it as
`migrationHead` in `release.json`, and signing refuses an archive without it.

To pin a newer Seszat release before releasing `nostreka-ai`, run
`./build-seszat.sh --bump [version]` (defaults to the latest `nostreka/seszat`
release), which updates `build-seszat.sh` and `seszat/SHA256SUMS` and checks
that `seszat/standalone.patch` applies cleanly.

The Ubuntu image records the binary package, version, architecture, source
package and source version in `/usr/share/doc/nostreka-ai/system-packages.tsv`.
This includes earlier versions retained in the base layer. See each package's
`/usr/share/doc/*/copyright` for license terms. CI fetches the corresponding
Ubuntu sources only on pushes to `main` (and reuses a cached bundle whenever
the built image's `system-packages.tsv` matches byte for byte). CI verifies the
SHA-256 digest of the pinned AI release's source bundle before indexing it as a
local APT source.
This keeps older versions from the base layer available after Ubuntu replaces
them. APT gets new versions from the live Ubuntu archive using the image's
archive keyring. The source versions must match the image manifest exactly.

For a local image, run `bash .github/system-sources.sh IMAGE build/archives`
on Linux amd64 with APT, curl, xz and `dpkg-scansources` from `dpkg-dev`.
When changing the Ubuntu base, verify that the pinned source bundle and live
archive cover the new manifest. Update the bundle URL and digest together
if a newer release contains the required versions.
Keep `system-packages.tsv` and `system-sources.tar` beside the OCI archive
for that build, including when distributing images outside GitHub. Retain the
source files for previously distributed images.

For published images use the matching [AI release](https://github.com/nostreka/nostreka/releases).
Verify the assets with `sha256sum -c --ignore-missing SHA256SUMS`, extract
`system-sources.tar` and run `sha256sum -c SHA256SUMS` in `sources/`. Use
`dpkg-source -x` on the matching `.dsc`. Run `dpkg-buildpackage -b -us -uc`
in the extracted tree in an Ubuntu build environment with the declared build
dependencies. A derived image can replace the system libraries without
changing the host archive.

## 2. Releasing `nostreka-ai` (`.github/workflows/release-ai.yml`)

1. Dispatch **Release Nostreka AI** from `main` with an `ai-v...` tag. The run
   releases the commit `main` pointed to at dispatch (if its `CI` `push` run is
   still running, the workflow waits for it automatically). Merges that land on
   `main` during the run do not stop it.
2. In the `sign-darwin` job (`macos-15`, `environment: release`), the workflow
   checks that the commit is on remote `main` and that the latest `push` CI run
   for that exact SHA completed with `success`, downloads `nostreka-ai-darwin` via
   `gh run download`, runs [`updates/sign-ai-macos.py`](updates/sign-ai-macos.py)
   in a throwaway keychain to sign `Nostreka AI.app` (the `nostreka-ai` host) and
   every other Mach-O binary (`node`, `spawn-helper`, `.node`, `.dylib`) with
   Developer ID Application, hardened
   runtime and secure timestamps, notarizes them via Apple `notarytool`,
   repacks `nostreka-ai-darwin-arm64.tar.gz` deterministically, and smoke-tests
   the repacked binaries and native addons under `com.apple.quarantine`.
3. The `browser-runtime` job (`environment: release`) signs and publishes the
   public Browser runtime for the new build, unless its range already includes it.
   See [Browser runtime](#browser-runtime-for-remote-tabs).
4. In the `publish` job (`ubuntu-latest`, `environment: release`), the workflow
   downloads the signed `nostreka-ai-darwin-signed` artifact and `nostreka-ai-linux`,
   signs `nostreka-ai.json` (covering both `.tar.gz` archives) in one
   secret-bearing step via `ai-release.mjs sign`, verifies it without the
   private key via `ai-release.mjs verify`, publishes both `.tar.gz` archives,
   `nostreka-ai-linux-amd64.oci.tar.gz`, `system-packages.tsv`,
   `system-sources.tar`, matching application sources, `nostreka-ai.json`, and
   checksums pinned to `GITHUB_SHA`, reads back every asset against the locally
   computed `SHA256SUMS`, and publishes the verified `nostreka-ai.json` to
   `updates/ai/latest.json` on the `browser-updates` branch (verifying monotonic
   `build` increase and readback). AI releases and browser promotions each try
   up to three pushes. After a rejected push, each starts from the latest branch
   head and rechecks its update before pushing again.

### Browser runtime for remote tabs

The optional Linux x86-64 Browser runtime has its own build sequence. Before enabling Browser in Fleet, deploy a Connect release that supports Browser grants. Prepare the clients and worker together.

1. Pick a published Remote Tabs commit for the viewer and worker. Download `https://codeload.github.com/nostreka/remote-tabs/tar.gz/COMMIT` using its full 40-character hash. Compare the extracted viewer sources with the reviewed commit. Record the SHA-256 of the downloaded archive and the filename `remote-tabs-COMMIT.tar.gz` in [client/remote-tabs.sha256](client/remote-tabs.sha256). The uncompressed Git export used to build the worker has its own digest. The desktop browser runs the page script from the same archive in tabs shared from this computer, so after raising the pin run `python3 -m unittest tests.test_gecko.Interaction.test_desktop_tab` in Remote Tabs, with `libpixels.so` built and `FIREFOX` set, and try a shared tab. Keep the list of script files in `build.sh` equal to `CONTROLS` in `remote_tabs/gecko.py`.
2. Pin the Seszat release with the Browser adapter using `./build-seszat.sh --bump VERSION`. Verify the inputs with `./build-seszat.sh --upstream`. Build the AI and desktop client packages with those pins. Run `python3 sources.py --ai` from the committed revision to check the source bundle. Changes to the native overlay also require a desktop browser build.
3. Follow the [worker assembly and qualification instructions](browser/README.md) using the same Remote Tabs commit. Verify Mozilla's signed checksums, test the worker and Firefox together in the release sandbox and produce a signed manifest. Set the supported AI build interval to releases tested with this worker. Check the renderer and wire versions and verify the final files without access to the private signing key.

Keep the runtime compatible with the installed AI builds as well as the new one. Test the oldest supported pair jumping directly to the new feeds, since offline hosts can miss releases. A host updates one component at a time. If neither candidate works with the installed counterpart, the host keeps the running pair until a compatible release appears.

**Qualify Firefox for Browser** looks for a new stable Firefox every day. It checks the release against Mozilla's pinned key, runs the release fixture and Remote Tabs' own test suites with the published worker, and pushes the branch `firefox-VERSION` with an updated `browser/qualified.json`. An issue holds the results and a link that opens the pull request. A failure opens an issue that names the failing check. Later runs try the same version again and close that report once it passes. The job never opens a pull request, signs, publishes or merges. If `browser/qualified.json` changes on `main` before you merge the branch, run the check again as described in [browser/README.md](browser/README.md#try-a-new-firefox).

For a new worker, qualify with a throwaway key. In `browser/qualified.json`, set `minAiBuild` to the oldest AI build tested with this runtime. Commit it with the Browser build number and the worker and Firefox records. Publish the exact worker archive with its notices at the pinned Remote Tabs release URL. Firefox remains hosted by Mozilla.

**Release Nostreka AI** keeps the public runtime usable by itself. Before it publishes anything else, it signs the runtime that is already public for a range that includes the new build and publishes it. It never publishes a newer worker or Firefox pinned on `main`. If this step fails, nothing is released. Fix the cause and re-run the failed jobs.

To publish a new worker or Firefox:

1. Release the desktop with the matching viewer first.
2. Dispatch **Sign Browser runtime** from `main`. It waits for the commit's CI, checks both downloads against the pins and signs them for AI builds from `minAiBuild` through the newest one covered.
3. Download the `browser-manifest` artifact and run `node browser/runtime-release.mjs publish latest.json`. This verifies the signature, publishes to `updates/browser/latest.json` on `browser-updates` and reads it back.

Each manifest needs a higher number than the public one, or hosts ignore it. Signing always counts on from the public number, and `build` in `browser/qualified.json` is only the lowest number to use. If an AI release published a runtime after you signed, `publish` refuses yours. Dispatch the signing again. After a gap, **Update when idle** checks both feeds again.

For managed images, stage the exact signed manifest with `node browser/runtime.mjs stage-pinned DEST AI_BUILD SIGNED_MANIFEST_FILE` from the signed AI package. Run `node browser/runtime.mjs qualify DEST AI_BUILD TEMP_PARENT` as an unprivileged user on the target platform. Set `NOSTREKA_BROWSER_RUNTIME` to the absolute runtime directory and `NOSTREKA_HOME` to a private per-person persistent volume. Use `nostreka-ai serve --browser-only` and pair the installation once with `nostreka-ai connect pair --browser --origin https://connect.example.org`, substituting the deployment's Connect origin.

Before replacing an image, check `nostreka-ai maintenance status` and acquire `nostreka-ai maintenance drain`. If busy, defer replacement, unless its owner has agreed to lose the open tabs. Check `nostreka-ai status` for the expected versions and a healthy service while the hold is in place. Release the hold with `nostreka-ai maintenance release` after verification or cancellation. Confirm both `ready: true` and `draining: false` before sending new opens.

## 3. Releasing the browser

Public browser releases on the `nostreka` channel run on a daily nightly cadence when browser changes have landed on `main` since the previous `v0.*` tag, and can also be run on demand whenever an off-schedule public release is needed.

From a clean checkout of the `main` commit to release, run:

```bash
./release.sh
```

The version comes from `displayVersion` in `patches/identity.patch`. The script starts while CI is
still running and does this:

1. Builds both platforms at once in a kept build tree on each build machine, and takes the
   conversation client that CI built from the same commit.
2. Signs both updates and has the previous release install them with Gecko's updater. The version,
   tabs, settings and drafts must survive the restart. On macOS, Apple notarizes the app first.
3. Waits for the `push` CI run, publishes the release with its source archive and both updates, and
   switches both `update.xml` files on `browser-updates` in one commit. **Browsers can now update.**
4. Adds the Linux archive and the notarized DMG, then updates the [Homebrew cask](homebrew/README.md)
   and the [Arch repository](arch/README.md).
5. Opens and merges a pull request that points the documentation at the release and raises the
   version, so `main` is ready for the next one.

An agent or remote session can end before the release does, and its background jobs end with it. Start
the script there as a user service, and follow `build/release.log`:

```bash
systemd-run --user --collect --unit=nostreka-release --same-dir -E PATH \
  $(compgen -e | grep '^GIT_' | sed 's/^/-E /') \
  -p StandardOutput="append:$PWD/build/release.log" -p StandardError="append:$PWD/build/release.log" ./release.sh
```

If it stops, fix the cause and run it again. It keeps the build ID and skips finished work. Logs are
in `build/release/<tag>/logs/`. Before step 3 nothing is public. After it, the script only finishes the
public version, even from a newer commit or after the build trees changed: it makes the missing
installers from the published updates and builds nothing. Run it once more to release the newer commit.
To leave a public version without installers, raise `displayVersion` instead.

A build that changes only JavaScript, styles or assets reuses compiled code through ccache. A new Zen
or Firefox version compiles everything once.

Run the whole Zen browser suite daily with `./release.sh --test` instead of during a release. It uses
the Linux build machine and publishes nothing. Check a rejected signature by hand after changing the updater, its certificate or
`updates/sign-release.py`: a MAR signed with an unrelated key must fail with error 19.

### Fast update channels (`dev` / custom)

For everyday testing without full release ceremony or Apple notarization, publish browser builds to a dedicated channel (for example `dev`) with `./updates/publish-channel.sh`. Each custom channel builds incrementally in its own `~/.cache/nostreka-<channel>-release` directory (never contending with `./release.sh`), reuses `nostreka-client` when client inputs have not changed, updates browsers purely by `MOZ_BUILD_DATE` without bumping versions or creating tags, and serves signed MAR archives from any HTTPS directory. See [updates/README.md](updates/README.md#custom-and-fast-update-channels) for setup, signing options, and one-time machine bootstrap.

### Set up the build machines

Each machine keeps `~/.cache/nostreka-release/` with a clone of this repository in `repo/` and an
`env` file that the script sources. The directory takes about 30 GB. Everything in it can be created
again, and the next release then compiles from scratch.

- **Linux x64** needs Docker, Python 3.9+, OpenSSL, the NSS tools and an authenticated `gh`.
- **Apple silicon** needs the tools in [BUILDING-macOS.md](BUILDING-macOS.md), OpenSSL 3, the NSS tools
  and `ccache`.

`env` puts those tools on `PATH` and sets the public update inputs from
[updates/README.md](updates/README.md#build-the-browser) and the references to the signing keys
listed in [`updates/sign-release.py`](updates/sign-release.py). `NOSTREKA_SECRET_COMMAND` prints the
secret for one reference, for example `op read --no-newline`. The keys exist only in a temporary
directory while packaging runs.

The machine that runs `release.sh` needs Docker for Linux amd64, GnuPG, `gh`, `jq`, rsync, Git commit signing
and SSH access to both build machines. It reads `~/.config/nostreka/browser-release.env`:

```bash
NOSTREKA_LINUX_HOST=linux-builder
NOSTREKA_MAC_HOST=mac-builder
NOSTREKA_SECRET_COMMAND="op read --no-newline"
NOSTREKA_ARCH_KEY="op://vault/arch-signing/private_key"
GIT_AUTHOR_NAME="<name>"
GIT_AUTHOR_EMAIL="<github-noreply-email>"
GIT_COMMITTER_NAME="<name>"
GIT_COMMITTER_EMAIL="<github-noreply-email>"
# If you push to GitHub over SSH:
NOSTREKA_GIT_REMOTE=git@github.com:nostreka/nostreka.git
HOMEBREW_TAP_REMOTE=git@github.com:nostreka/homebrew-tap.git
```

GitHub Pages serves `docs/` from `main`. Leave `docs/CNAME` in place. Changing the domain in Pages
settings can create a commit with the account email.
