# Building Nostreka on Apple silicon

Run `./build-macos.sh` from the repository root in a native arm64 shell. The script prepares the [pinned Zen source](zen.rev) with the shared patches and overlay, builds Firefox and packages `Nostreka.app` and a local disk image. It prints the path to the executable.

The verified build used the macOS 27.2 SDK from Xcode, Git, Bash, Node.js 22 with npm, Python 3.12, rustup, GNU tar (`gtar`), XZ, GNU Make (`gmake`) and Zstandard. With `ccache` on `PATH`, later builds reuse unchanged code. Check that `python3` and `node` resolve to the intended versions. Rustup selects Zen’s pinned Rust toolchain. Allow space for the source, compiler tools and output. The first build used about 21 GiB in total.

## Package the browser and service

Prepare the [Seszat release inputs](BUILDING.md#seszat-release-inputs) and run `./build-seszat.sh --client` to stage the [conversation client](BUILDING.md#browser-package). Run `./package.sh` on the Mac to sign the nested executables and app and verify the disk image.

For cross-staging, run `cargo build --release --locked --manifest-path host/Cargo.toml` and `python3 host/notices.py host/target/release` with `rust-docs` installed on the Mac. On Linux x64, set `SESZAT_TARGET=darwin-arm64` and `NOSTREKA_HOST_BIN_DIR` (pointing to `nostreka-ai`, `nostreka-install` and `rust-notices/` built on Apple silicon) for each `./build-seszat.sh` command to cross-stage under `build/packlab/darwin-arm64/`. Copy `nostreka-client-darwin-arm64.tar.gz` and its `.sha256` sidecar into `build/archives/` on the Mac at the same revision. The browser downloads and updates Nostreka AI automatically from the signed release feed; the service runs on its own outside the disk image.

## Run with a separate profile

```sh
mkdir -p build/macos/profile
"build/zen-$(cat zen.rev)/engine/obj-nostreka/dist/nostreka/Nostreka.app/Contents/MacOS/nostreka" --profile "$PWD/build/macos/profile"
```

## Rebuild existing JavaScript or CSS files

For edits to files already imported from `overlay/src/`, run these commands from the repository root in Bash. Changes to patches, build configuration or the file list need the full build script.

```bash
set -e
revision=$(git rev-parse --verify HEAD)
export NOSTREKA_REVISION="$revision" SURFER_PLATFORM=darwin SURFER_COMPAT=aarch64
./build.sh --prepare
cd "build/zen-$(cat zen.rev)/engine"
./mach build faster
./mach package-multi-locale --locales en-US pl
```

## Release signing

Default builds use an ad hoc signature and disable updates. For a release, configure [signed browser updates](updates/README.md) before the full build. Use a trusted Mac packaging job with Xcode’s command line tools. Supply these additional inputs only to `./package.sh --release` and `./package.sh --installer`. [`sign-release.py`](updates/sign-release.py) prepares them.

- `NOSTREKA_MAC_IDENTITY` selects a valid Developer ID Application certificate by full identity name or SHA-1 fingerprint. The job must already have access to its signing key.
- `NOSTREKA_NOTARY_PROFILE` names the existing `notarytool` keychain profile.
- `NOSTREKA_MAC_KEYCHAIN` optionally gives the absolute path to the unlocked keychain containing both. Otherwise the system keychain search list and default notary keychain apply. The keychain must not lock automatically, because notarizing the app can take longer than the 5-minute timeout of a new keychain. Run `security set-keychain-settings` on it before packaging. Packaging refuses a keychain with a timeout.

Packaging signs nested Mach-O files, frameworks and helpers before the application, with hardened runtime and secure timestamps. It uses Firefox’s production entitlements without Mozilla’s application identifier or restricted passkey entitlement. The client’s Node executable needs JIT. Packaging submits the app to Apple, staples and validates the ticket, and checks Gatekeeper. The disk image and complete MAR use that same stapled app. The disk image also gets its own signature, notarization and Gatekeeper check.

See [distribution requirements](BUILDING.md#distribution) before sharing binaries.
