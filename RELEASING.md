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

Runs on `pull_request` and `push` to `main` on `ubuntu-latest` (`contents: read`,
no secrets): `./build.sh --prepare`, `./build-seszat.sh --upstream`, `--smoke`,
`--package` and `--client` for `linux-x64` and `darwin-arm64`, Linux startup
and SDK checks, `*.test.{mjs,js}` if present, and a `Dockerfile.ai` build from
the exact verified `nostreka-ai-linux-x64.tar.gz` (`AI_SHA256` +
`org.opencontainers.image.revision=$GITHUB_SHA`) with a read-only isolated
container smoke check. On `push` to `main`, it also embeds
`NOSTREKA_AI_UPDATE_KEY` and `NOSTREKA_AI_BUILD=$GITHUB_RUN_NUMBER`, exports
the verified image as `nostreka-ai-linux-amd64.oci.tar.gz` (checking
`oci-layout` and `index.json`), runs `python3 sources.py --ai`, and uploads
`nostreka-ai-release`.

The Ubuntu image records the binary package, version, architecture, source
package and source version in `/usr/share/doc/nostreka-ai/system-packages.tsv`.
This includes earlier versions retained in the base layer. See each package's
`/usr/share/doc/*/copyright` for license terms. CI fetches the corresponding
Ubuntu sources only on pushes to `main`. CI verifies the SHA-256 digest of the
pinned AI release's source bundle before indexing it as a local APT source.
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

1. Wait for the latest `CI` (`push`) run on current `main` to finish green.
2. Dispatch **Release Nostreka AI** from `main` with an `ai-v...` tag (default
   `ai-v0.1.0-alpha.8`).
3. The workflow checks remote `main` HEAD and that the latest `push` CI run for
   that exact SHA completed with `success`, downloads `nostreka-ai-release` via
   `gh run download`, signs `nostreka-ai.json` (covering both `.tar.gz`
   archives) in one secret-bearing step via `ai-release.mjs sign`, verifies it
   without the private key via `ai-release.mjs verify`, publishes both `.tar.gz`
   archives, `nostreka-ai-linux-amd64.oci.tar.gz`, `system-packages.tsv`,
   `system-sources.tar`, matching application sources,
   `nostreka-ai.json`, and checksums pinned to `GITHUB_SHA`, and reads back
   every asset against the locally computed `SHA256SUMS`.

## 3. Releasing the browser (local builds + GitHub publication)

For the in-browser AI installer, use the signed archives from the [AI release](https://github.com/nostreka/nostreka/releases/tag/ai-v0.1.0-alpha.8). Verify both archives and `nostreka-ai.json` with `ai-release.mjs verify` as in the AI release workflow. For build 141, put all three files in `build/archives/` and use the Ed25519 public key from an earlier trusted installation. Place the matching archive and its `.sha256` in each builder’s `build/archives/`. When selecting a new AI release, update [both pins](updates/nostreka-ai.sha256) from the verified archives. `package.sh --release` checks the pin and compares the host inputs with the browser checkout, excluding only the separately maintained `HOST.md`. The browser ships just the checksum.

```bash
NOSTREKA_AI_UPDATE_KEY=/path/to/trusted-update.pub.pem NOSTREKA_AI_BUILD=141 \
  node ai-release.mjs verify ai-v0.1.0-alpha.8 build/archives
```

Build and package both platforms locally from the same green `main` commit
following [`updates/README.md`](updates/README.md) and
[`BUILDING-macOS.md`](BUILDING-macOS.md), plus `python3 sources.py` for the
matching source archive. Collect both platform outputs into one `build/archives/`
directory (`nostreka-<ver>-linux-x64.tar.gz`, `nostreka-<ver>-darwin-arm64.dmg`,
`nostreka-<sha>-source.tar`, their `.sha256` sidecars, and both
`updates/browser/{Linux_x86_64-gcc3,Darwin_aarch64-gcc3}/nostreka/{update.xml,*.mar,*.mar.sha256}`).

Publish the GitHub prerelease and verify live downloads:

```bash
.github/scripts/publish-browser-release.sh release v0.1.0-alpha.9 build/archives
```

Verify the real GitHub redirect with Gecko on an isolated test channel. Run
`promote` as a regular user with Docker for Linux amd64, GnuPG (`gpg` and
`gpgv`), the [Arch signing key](arch/README.md#add-the-repository) available
locally for signing, and Git commit signing configured. Set explicit Git
identity variables to keep personal email addresses out of the commits.

Promotion packages the verified Linux archive in a network-isolated Arch
container. The host signs the package and databases, verifies their public
downloads on the fixed `arch-x86_64` release, then publishes both `update.xml`
files together to `browser-updates`. Use a new browser version for every
release. To resume an interrupted promotion, rerun it with the same inputs.
Existing versioned packages must match byte for byte.

```bash
GIT_AUTHOR_NAME="<name>" \
GIT_AUTHOR_EMAIL="<github-noreply-email>" \
GIT_COMMITTER_NAME="<name>" \
GIT_COMMITTER_EMAIL="<github-noreply-email>" \
.github/scripts/publish-browser-release.sh promote v0.1.0-alpha.9 build/archives
```

In an isolated Arch installation, [add the repository](arch/README.md) and
confirm that `pacman -Syu` upgrades the previous package. Restart the browser
as a regular user and check the version and profile in `about:support`.

## 4. Update the download page

Once the downloads are public, update the version labels and release links in
`docs/index.html` and `docs/pl/index.html`. Check the published links on
[nostreka.com](https://nostreka.com/) and [the Polish page](https://nostreka.com/pl/),
including the redirects to both installers. GitHub Pages serves `docs/` from
`main`. Leave `docs/CNAME` in place. Changing the domain in Pages settings can
create a commit with the account email.
