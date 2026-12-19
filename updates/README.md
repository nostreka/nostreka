# Signed browser updates

Default builds disable Gecko’s updater. Installing an update-enabled standalone build opts into one channel, `nostreka`. A default installation needs one manual replacement at the same path. Use a writable installation directory for standalone builds on both platforms. The browser does not install a privileged Mac helper. The [Arch package](../arch/README.md) disables Gecko’s updater and receives updates through pacman.

Gecko checks a stable HTTPS manifest and verifies each complete Mozilla Archive (MAR) against the public certificate in the installed updater. The normal restart applies the update. The archive contains only the browser and its client. Checks need no account, profile identifier, Connect session or running Nostreka AI service. The profile and optional service live outside the installation.

## Build the browser

Start with a clean checkout of the release commit for each platform and follow [Building Nostreka](../BUILDING.md). Use a fresh `build/` directory for a release. Keep the same manifest base URL and public certificate across releases. Rotating the key requires a transition build signed with the previous key or a manual install.

Install Python 3.9+ with LZMA support. Set these public inputs for the build and packaging commands in Bash.

```bash
export NOSTREKA_UPDATE_BASE_URL=https://raw.githubusercontent.com/nostreka/nostreka/browser-updates
export NOSTREKA_UPDATE_CERT=/path/to/public.der
export NOSTREKA_REVISION=$(git rev-parse --verify HEAD)
./build.sh
./build-seszat.sh --client
```

Use `./build-macos.sh` on Apple silicon. The base URL must be an HTTPS directory. A port and a trailing slash are optional. Omit credentials, query strings, fragments, encoded characters and relative path components. The browser appends `/updates/browser/%BUILD_TARGET%/%CHANNEL%/update.xml`. Anyone can fetch the manifests and release assets without a GitHub token.

The absolute certificate path must point to a single RSA-4096 X.509 certificate in DER format. Both updater verification slots pin that certificate. `NOSTREKA_REVISION` defaults to HEAD. To supply a build ID, set `MOZ_BUILD_DATE` to a later 14-digit UTC timestamp (`YYYYMMDDhhmmss`) before building and keep it through packaging. Gecko otherwise assigns the build ID.

## Package a release

Install XZ and the NSS tools including `certutil`. Only the trusted packaging job needs signing access. Supply a private NSS SQL database usable by `signmar` without prompting. Keep it outside the checkout, build container, caches and release files.

```bash
export NOSTREKA_MAR_DATABASE=/path/to/nss-database
export NOSTREKA_MAR_NICKNAME=browser-updates
export NOSTREKA_MAR_BASE_URL=https://github.com/nostreka/nostreka/releases/download/v0.1.0-alpha.12/
./package.sh --release
```

The [0.1a12 browser release](https://github.com/nostreka/nostreka/releases/tag/v0.1.0-alpha.12) uses tag `v0.1.0-alpha.12` and BuildID `20261219191908` on both platforms. Both updates use the same [source archive](https://github.com/nostreka/nostreka/releases/download/v0.1.0-alpha.12/nostreka-58a4267c73d4a712dba5b34d80e3f4ac69504f50-source.tar). Set `NOSTREKA_MAR_BASE_URL` to the permanent release asset directory for that tag. GitHub redirects the download to a temporary URL. Only store the permanent URL in the manifest. For a local trial, omit this variable to serve the MAR next to the manifest.

On macOS, supply the [Developer ID and notary inputs](../BUILDING-macOS.md#release-signing) before `--release`. This submits the app and then the DMG to Apple for notarization. Neither platform publishes release assets or changes a live feed.

For a local update trial with a disposable NSS database, use `./package.sh --mar`. This still signs and verifies the MAR. On Mac it signs the app ad hoc and skips Apple’s services. `./package.sh` alone creates only the development installer and checksum.

## Verify and publish

Release packaging checks the clean commit against `SourceStamp`, the client and optional companion inputs, the staged update channel and the embedded certificate. It signs the MAR, verifies its signature and compares the installation instructions, file contents and executable bits to the image used for the installer.

Under `build/archives/`, collect the installer `nostreka-<version>-linux-x64.tar.gz` or `nostreka-<version>-darwin-arm64.dmg`, its `.sha256` and the [matching sources](../BUILDING.md#distribution). Each `updates/browser/<target>/nostreka/` directory holds `update.xml`, `nostreka-<version>-<buildID>-<platform>-<sha512-prefix>.mar` and its `.sha256`.

1. Test a clean install and a normal restart upgrade from the previous release in isolated writable directories. Confirm the new build ID in `about:support`. Check the existing profile, saved tabs and an open conversation. Confirm any running service kept its version and remained available to another client.
2. On a separate test channel, serve a MAR signed by an unrelated key with a matching manifest digest and size. Expect Gecko to reject it with error 19 and keep the installed version intact.
3. Publish the exact tested installers, matching source archive, MARs and checksums. Download through the public asset URLs and compare with the tested files. Check each MAR against the manifest size and SHA-512. Exercise the redirect with Gecko on an isolated channel before switching the public feed.
4. Run [the browser promotion step](../RELEASING.md) to publish the Arch package and commit both `updates/browser/<target>/nostreka/update.xml` files together to the `browser-updates` branch of `nostreka/nostreka`. Use `Linux_x86_64-gcc3` and `Darwin_aarch64-gcc3` as the respective targets. Check both raw URLs against the tested manifests after GitHub’s caches refresh. Keep previous assets available while clients may still see the previous manifests.

Gecko 162 [overrides the response MIME type](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_RELEASE/toolkit/mozapps/update/UpdateService.sys.mjs#L5646-L5657) to parse XML even when GitHub Raw serves plain text. Its [incremental downloader](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_RELEASE/netwerk/base/nsIncrementalDownload.cpp#L836-L900) follows redirects and forwards byte ranges. CI should check the SHA-512 digest independently. Gecko’s [download check](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_RELEASE/toolkit/mozapps/update/UpdateService.sys.mjs#L6089-L6114) compares file sizes and the native updater authenticates the signed MAR.
