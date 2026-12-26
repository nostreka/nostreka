# Signed browser updates

Default builds disable Gecko’s updater. Installing an update-enabled standalone build opts into one channel, `nostreka`. A default installation needs one manual replacement at the same path. Use a writable installation directory for standalone builds on both platforms. The browser does not install a privileged Mac helper. The [Arch package](../arch/README.md) disables Gecko’s updater and receives updates through pacman.

Gecko checks a stable HTTPS manifest and verifies each complete Mozilla Archive (MAR) against the public certificate in the installed updater. The normal restart applies the update. The archive contains only the browser and its client. Checks need no account, profile identifier, Connect session or running Nostreka AI service. The profile and optional service live outside the installation.

## Build the browser

Start with a clean checkout of the release commit for each platform and follow [Building Nostreka](../BUILDING.md). Keep the same manifest base URL and public certificate across releases. Rotating the key requires a transition build signed with the previous key or a manual install.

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

[`release.sh`](../RELEASING.md#3-releasing-the-browser) runs these steps for both platforms. `python3 updates/sign-release.py --release` imports the signing keys into temporary storage and calls `./package.sh --release`. That command checks the clean commit against `SourceStamp`, the client inputs, the staged update channel and the embedded certificate. It signs the MAR, verifies its signature and compares the installation instructions, file contents and executable bits with the staged application. On macOS the app is notarized first. `./package.sh --installer` later packs the same application into the Linux archive or the DMG.

Set `NOSTREKA_MAR_BASE_URL` to the permanent release asset directory for the tag. GitHub redirects the download to a temporary URL. Only store the permanent URL in the manifest.

For a local update trial with a disposable NSS database, install XZ and the NSS tools, set `NOSTREKA_MAR_DATABASE` and `NOSTREKA_MAR_NICKNAME` and run `./package.sh --mar`. Leave `NOSTREKA_MAR_BASE_URL` unset to serve the MAR next to the manifest. This still signs and verifies the MAR. On Mac it signs the app ad hoc and skips Apple’s services. `./package.sh` alone creates only the development installer and checksum.

Under `build/archives/`, each `updates/browser/<target>/nostreka/` directory holds `update.xml`, `nostreka-<version>-<buildID>-<platform>-<sha512-prefix>.mar` and its `.sha256`. The targets are `Linux_x86_64-gcc3` and `Darwin_aarch64-gcc3`.

`python3 updates/test-update.py <previous installer> <update directory>` installs the previous release in a private directory, lets Gecko download and apply the update, and checks the new build and the kept profile.

The feed is the `browser-updates` branch of `nostreka/nostreka`. GitHub caches it for up to five minutes. Browsers check it every hour and when someone opens **About Nostreka**. Keep previous assets available while clients may still see the previous manifests.

## Custom and fast update channels

To run a second update channel (for example `dev` or `nightly`) without a full public release, set `NOSTREKA_UPDATE_CHANNEL` alongside a dedicated HTTPS base URL and RSA-4096 MAR certificate:

```bash
export NOSTREKA_UPDATE_CHANNEL=dev
export NOSTREKA_UPDATE_BASE_URL=https://updates.example.com
export NOSTREKA_UPDATE_CERT=/path/to/dev-update.der
export NOSTREKA_DISABLE_LTO=1
```

A custom channel uses its own `MOZ_UPDATE_CHANNEL` and `ACCEPTED_MAR_CHANNEL_IDS` while keeping `MOZ_APP_REMOTINGNAME` (`nostreka-nostreka`) and the macOS bundle identifier unchanged, so replacing an existing installation at the same path reuses the browser profile. Gecko updates purely on a newer `MOZ_BUILD_DATE` (`YYYYMMDDhhmmss`) without bumping `displayVersion`. Custom channels also poll for updates every 5 minutes (`app.update.interval = 300`), show the restart badge immediately once an update is staged (`app.update.badgeWaitTime = 0`), and raise `app.update.backgroundMaxErrors` to `20` so brief periods away from a private feed do not immediately trigger a manual-update warning.

On macOS, MAR updates applied in place do not set `com.apple.quarantine`, so Apple notarization is not required for channel updates. Set `NOSTREKA_MAC_IDENTITY` (or `NOSTREKA_MAC_CERTIFICATE` with `python3 updates/sign-release.py --channel`) to sign with either a `Developer ID Application` certificate or a locally trusted Code Signing certificate — this keeps Hardened Runtime, Firefox entitlements, and a stable Designated Requirement (preserving TCC and Keychain permissions across updates) while skipping `notarytool` and `stapler`. Leave `NOSTREKA_MAC_IDENTITY` unset to fall back to ad-hoc signing.

`./updates/publish-channel.sh` builds selected platforms (`--platform darwin-arm64|linux-x64|all`), reuses a fresh `nostreka-client` archive when client inputs have not changed, signs the MAR without notarization, and atomically publishes `update.xml` and the `.mar` into `NOSTREKA_PUBLISH_DIR` (pruning older MARs beyond `NOSTREKA_KEEP_MARS`, default `3`) or hands the staged directory to `NOSTREKA_PUBLISH_COMMAND`. Pass `--installer` to also produce a bootstrap `.dmg` or `.tar.gz`.

Configure `~/.config/nostreka/browser-channel.env` (or `--config <file>`):

```bash
NOSTREKA_UPDATE_CHANNEL=dev
NOSTREKA_UPDATE_BASE_URL=https://updates.example.com
NOSTREKA_PUBLISH_DIR=/srv/nostreka-browser-updates
NOSTREKA_MAC_HOST=mac-builder      # or local; omit to skip macOS
NOSTREKA_LINUX_HOST=linux-builder  # or local; omit to skip Linux
```

Each remote build host uses its own per-channel cache directory (`NOSTREKA_CHANNEL_CACHE`, default `.cache/nostreka-<channel>-release`, kept separate from `.cache/nostreka-release` so channel builds and full releases never contend on the same tree) and loads `env` (if present) followed by `channel-<name>.env` for channel-specific `NOSTREKA_UPDATE_CERT`, `NOSTREKA_MAR_KEY`, and macOS signing variables. Each build there first removes Gecko trees of other Zen revisions. A `local` host builds in your own checkout, where nothing is removed.

Gecko 162 [overrides the response MIME type](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_RELEASE/toolkit/mozapps/update/UpdateService.sys.mjs#L5646-L5657) to parse XML even when GitHub Raw serves plain text. Its [incremental downloader](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_RELEASE/netwerk/base/nsIncrementalDownload.cpp#L836-L900) follows redirects and forwards byte ranges. CI should check the SHA-512 digest independently. Gecko’s [download check](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_RELEASE/toolkit/mozapps/update/UpdateService.sys.mjs#L6089-L6114) compares file sizes and the native updater authenticates the signed MAR.
