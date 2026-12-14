# Signed browser updates

Default builds disable Gecko’s updater. Installing an update-enabled build opts into one channel, `nostreka`. A default installation needs one manual replacement at the same path. Use a writable installation directory on both platforms. The browser does not install a privileged Mac helper.

Gecko checks a stable HTTPS manifest and verifies each complete Mozilla Archive (MAR) against the public certificate in the installed updater. The normal restart applies the update. The archive contains only the browser and its client. Checks need no account, profile identifier, Connect session or running Nostreka AI service. The profile and optional service live outside the installation.

## Build the browser

Start with a clean checkout of the release commit for each platform and follow [Building Nostreka](../BUILDING.md). Use a fresh `build/` directory for a release. Keep the same host and public certificate across releases. Rotating the key requires a transition build signed with the previous key or a manual install.

Install Python 3.9+ with LZMA support. Set these public inputs for the build and packaging commands in Bash.

```bash
export NOSTREKA_UPDATE_HOST=updates.example.org
export NOSTREKA_UPDATE_CERT=/path/to/public.der
export NOSTREKA_REVISION=$(git rev-parse --verify HEAD)
./build.sh
./build-seszat.sh --client
```

Use `./build-macos.sh` on Apple silicon. The host can include a port. The absolute certificate path must point to a single RSA-4096 X.509 certificate in DER format. Both updater verification slots pin that certificate. `NOSTREKA_REVISION` defaults to HEAD. To supply a build ID, set `MOZ_BUILD_DATE` to a later 14-digit UTC timestamp (`YYYYMMDDhhmmss`) before building and keep it through packaging. Gecko otherwise assigns the build ID.

## Package a release

Install XZ and the NSS tools including `certutil`. Only the trusted packaging job needs signing access. Supply a private NSS SQL database usable by `signmar` without prompting. Keep it outside the checkout, build container, caches and release files.

```bash
export NOSTREKA_MAR_DATABASE=/path/to/nss-database
export NOSTREKA_MAR_NICKNAME=browser-updates
export NOSTREKA_MAR_BASE_URL=https://github.com/nostreka/nostreka/releases/download/v0.1a1/
./package.sh --release
```

`NOSTREKA_MAR_BASE_URL` is optional. Set it to the HTTPS directory of a versioned release, with no credentials, query or fragment. Omit it to serve the MAR next to the manifest. The build always uses the same manifest path.

On macOS, supply the [Developer ID and notary inputs](../BUILDING-macOS.md#release-signing) before `--release`. This submits the app and then the DMG to Apple for notarization. Neither platform publishes release assets or changes a live feed.

For a local update trial with a disposable NSS database, use `./package.sh --mar`. This still signs and verifies the MAR. On Mac it signs the app ad hoc and skips Apple’s services. `./package.sh` alone creates only the development installer and checksum.

## Verify and publish

Release packaging checks the clean commit against `SourceStamp`, the client and optional companion inputs, the staged update channel and the embedded certificate. It signs the MAR, verifies its signature and compares the installation instructions, file contents and executable bits to the image used for the installer.

Under `build/archives/`, collect the installer `nostreka-<version>-linux-x64.tar.gz` or `nostreka-<version>-darwin-arm64.dmg`, its `.sha256` and the [matching sources](../BUILDING.md#distribution). Each `updates/browser/<target>/nostreka/` directory holds `update.xml`, `nostreka-<version>-<buildID>-<platform>-<sha512-prefix>.mar` and its `.sha256`.

1. Test a clean install and a normal restart upgrade from the previous release in isolated writable directories. Confirm the new build ID in `about:support`. Check the existing profile, saved tabs and an open conversation. Confirm any running service kept its version and remained available to another client.
2. On a separate test channel, serve a MAR signed by an unrelated key with a matching manifest digest and size. Expect Gecko to reject it with error 19 and keep the installed version intact.
3. Publish the exact tested installers, matching source archive, MARs and checksums. Download through the public asset URLs and compare with the tested files. Check each MAR against the manifest size and SHA-512. Exercise the redirect with Gecko on an isolated channel before switching the public feed.
4. Replace the manifests last at `https://<host>/updates/browser/<target>/nostreka/update.xml`. Use `Linux_x86_64-gcc3` and `Darwin_aarch64-gcc3` as the respective targets. Serve each XML file directly over HTTPS. Keep previous versioned assets available to clients with a cached manifest.
