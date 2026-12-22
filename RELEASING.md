<!-- SPDX-License-Identifier: MPL-2.0 -->
# Releasing Nostreka

`nostreka-ai` and the desktop browser release independently on GitHub. Everyday
CI uses no secrets; AI release signing runs only in the protected `release`
environment on `main`. Heavy browser builds, Apple Developer ID notarization,
and MAR signing run locally on Linux and Apple Silicon.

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
   in a throwaway keychain to sign every Mach-O binary (`nostreka-ai`, `node`,
   `spawn-helper`, `.node`, `.dylib`) with Developer ID Application, hardened
   runtime and secure timestamps, notarizes them via Apple `notarytool`,
   repacks `nostreka-ai-darwin-arm64.tar.gz` deterministically, and smoke-tests
   the repacked binaries and native addons under `com.apple.quarantine`.
3. In the `publish` job (`ubuntu-latest`, `environment: release`), the workflow
   downloads the signed `nostreka-ai-darwin-signed` artifact and `nostreka-ai-linux`,
   signs `nostreka-ai.json` (covering both `.tar.gz` archives) in one
   secret-bearing step via `ai-release.mjs sign`, verifies it without the
   private key via `ai-release.mjs verify`, publishes both `.tar.gz` archives,
   `nostreka-ai-linux-amd64.oci.tar.gz`, `system-packages.tsv`,
   `system-sources.tar`, matching application sources, `nostreka-ai.json`, and
   checksums pinned to `GITHUB_SHA`, reads back every asset against the locally
   computed `SHA256SUMS`, and publishes the verified `nostreka-ai.json` to
   `updates/ai/latest.json` on the `browser-updates` branch (verifying monotonic
   `build` increase and readback).

### Browser runtime for remote tabs

The optional Linux x86-64 Browser runtime has its own build sequence. Before enabling Browser in Fleet, deploy a Connect release that supports Browser grants. Prepare the clients and worker together.

1. Pick a published Remote Tabs commit for the viewer and worker. Download `https://codeload.github.com/nostreka/remote-tabs/tar.gz/COMMIT` using its full 40-character hash. Compare the extracted viewer sources with the reviewed commit. Record the SHA-256 of the downloaded archive and the filename `remote-tabs-COMMIT.tar.gz` in [client/remote-tabs.sha256](client/remote-tabs.sha256). The uncompressed Git export used to build the worker has its own digest.
2. Pin the Seszat release with the Browser adapter using `./build-seszat.sh --bump VERSION`. Verify the inputs with `./build-seszat.sh --upstream`. Build the AI and desktop client packages with those pins. Run `python3 sources.py --ai` from the committed revision to check the source bundle. Changes to the native overlay also require a desktop browser build.
3. Follow the [worker assembly and qualification instructions](browser/README.md) using the same Remote Tabs commit. Verify Mozilla's signed checksums, test the worker and Firefox together in the release sandbox and produce a signed manifest. Set the supported AI build interval to releases tested with this worker. Check the renderer and wire versions and verify the final files without access to the private signing key.

Keep the runtime compatible with the installed AI builds as well as the new one. Test the oldest supported pair jumping directly to the new feeds, since offline hosts can miss releases. A host updates one component at a time. If neither candidate works with the installed counterpart, the host keeps the running pair until a compatible release appears.

For official releases, qualify with a throwaway key. In `browser/qualified.json`, set `minAiBuild` to the oldest AI build tested with this runtime. Commit it with the Browser build number and the worker and Firefox records. Increment the Browser build even when only the compatibility range changes. Publish the exact worker archive with its notices at the pinned Remote Tabs release URL. Firefox remains hosted by Mozilla.

Run **Sign Browser runtime** on green `main`. It checks both downloads against the pins and signs for the range from `minAiBuild` through the successful AI build on that commit. Download the `browser-manifest` artifact and repeat `runtime-release.mjs verify` with those bounds and the production public key. Publish the monotonically newer manifest to `updates/browser/latest.json` on `browser-updates`. Read it back and verify the signature before promoting the matching AI feed. After a gap, **Update when idle** checks both feeds again.

For managed images, stage the exact signed manifest with `node browser/runtime.mjs stage-pinned DEST AI_BUILD SIGNED_MANIFEST_FILE` from the signed AI package. Run `node browser/runtime.mjs qualify DEST AI_BUILD TEMP_PARENT` as an unprivileged user on the target platform. Set `NOSTREKA_BROWSER_RUNTIME` to the absolute runtime directory and `NOSTREKA_HOME` to a private per-person persistent volume. Use `nostreka-ai serve --browser-only` and pair the installation once with `nostreka-ai connect pair --browser --origin https://connect.example.org`, substituting the deployment's Connect origin.

Before replacing an image, check `nostreka-ai maintenance status` and acquire `nostreka-ai maintenance drain`. If busy, defer replacement. Check `nostreka-ai status` for the expected versions and a healthy service while the hold is in place. Release the hold with `nostreka-ai maintenance release` after verification or cancellation. Confirm both `ready: true` and `draining: false` before sending new opens.

## 3. Releasing the browser (local builds + GitHub publication)

The packaged browser bundles `ai-release.mjs` and the Ed25519 public key
[`updates/nostreka-ai.pub.pem`](updates/nostreka-ai.pub.pem) inside
`nostreka-client/` and fetches/updates Nostreka AI automatically from the signed
`updates/ai/latest.json` feed on `browser-updates`. No companion AI archive needs
to be placed in `build/archives/` for browser packaging.

Build and package both platforms locally from the same green `main` commit
following [`updates/README.md`](updates/README.md) and
[`BUILDING-macOS.md`](BUILDING-macOS.md), plus `python3 sources.py` for the
matching source archive. Collect both platform outputs into one `build/archives/`
directory (`nostreka-<ver>-linux-x64.tar.gz`, `nostreka-<ver>-darwin-arm64.dmg`,
`nostreka-<sha>-source.tar`, their `.sha256` sidecars, and both
`updates/browser/{Linux_x86_64-gcc3,Darwin_aarch64-gcc3}/nostreka/{update.xml,*.mar,*.mar.sha256}`).

Publish the GitHub prerelease and verify live downloads:

```bash
.github/scripts/publish-browser-release.sh release v0.1.0-alpha.8 build/archives
```

Verify the real GitHub redirect with Gecko on an isolated test channel. Run
`promote` as a regular user with Docker for Linux amd64, GnuPG (`gpg` and
`gpgv`), the [Arch signing key](arch/README.md#add-the-repository) available
locally for signing, and Git commit signing configured. Set explicit Git
identity variables to keep personal email addresses out of the commits.

Promotion packages the verified Linux archive in a network-isolated Arch
container, signs and verifies the pacman package and databases on `arch-x86_64`,
updates `Casks/nostreka.rb` in [`nostreka/homebrew-tap`](homebrew/README.md) with
the verified macOS DMG digest, and publishes both `update.xml` files together to
`browser-updates`. Use a new browser version for every release. To resume an
interrupted promotion, rerun it with the same inputs. Existing versioned
packages must match byte for byte.

```bash
GIT_AUTHOR_NAME="<name>" \
GIT_AUTHOR_EMAIL="<github-noreply-email>" \
GIT_COMMITTER_NAME="<name>" \
GIT_COMMITTER_EMAIL="<github-noreply-email>" \
.github/scripts/publish-browser-release.sh promote v0.1.0-alpha.8 build/archives
```

In an isolated Arch installation, [add the repository](arch/README.md) and
confirm that `pacman -Syu` upgrades the previous package. Restart the browser
as a regular user and check the version and profile in `about:support`.

### Clean up the build machines

The release is finished once both build machines are clean. A full build
directory takes about 20 GB, and a few leftovers are enough to stop other work
on a shared machine.

After promotion and the update checks pass, delete this release's build
directory on each machine, including the checkout, Gecko build tree, QA app
copies and test profiles. Delete its build containers and images too. The
installers, MARs and source archive stay available on GitHub. Keep one copy of
the compiler toolchains (`.mozbuild`) outside the release directory for the next
build.

If a release is abandoned or rebuilt from a newer commit, delete the superseded
build as well. Check that no process still uses a directory before deleting it,
and leave other releases that are still in progress alone.

## 4. Update the download page

Once the downloads are public, update the version labels and release links in
`docs/index.html`. Check the published links on [nostreka.com](https://nostreka.com/),
including the redirects to both installers. GitHub Pages serves `docs/` from
`main`. Leave `docs/CNAME` in place. Changing the domain in Pages settings can
create a commit with the account email.
