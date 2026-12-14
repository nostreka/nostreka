# Building Nostreka on Apple silicon

Run `./build-macos.sh` from the repository root in a native arm64 shell. The script prepares the [pinned Zen source](zen.rev) with the shared patches and overlay, builds Firefox and packages `Nostreka.app` and a local disk image. It prints the path to the executable.

The verified build used the macOS 27.2 SDK from Xcode, Git, Bash, Node.js 22 with npm, Python 3.12, rustup, GNU tar (`gtar`), XZ, GNU Make (`gmake`) and Zstandard. Check that `python3` and `node` resolve to the intended versions. Rustup selects Zen’s pinned Rust toolchain. Allow space for the source, compiler tools and output. The first build used about 21 GiB in total.

## Package the browser and service

Switch to Node.js 24.13.1 or later with npm 11 for the [conversation client](BUILDING.md#browser-package) and pnpm for the [optional host](BUILDING.md#nostreka-ai-service). Run `./build-seszat.sh --client` to stage the client. To enable installation of a local host from the browser, also run `./build-seszat.sh --package`. Run `./package.sh` on the Mac to sign the nested executables and app and verify the disk image.

On Linux x64, set `SESZAT_TARGET=darwin-arm64` for each `./build-seszat.sh` command to cross-stage under `build/packlab/darwin-arm64/`. Copy `nostreka-client-darwin-arm64.tar.gz` and its `.sha256` sidecar into `build/archives/` on the Mac at the same revision. Include `nostreka-ai-darwin-arm64.tar.gz` and its sidecar there if you want to pin that archive for installation. The service runs on its own outside the disk image.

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
./mach package
```

Automatic updates are off by default. To enable them, configure [signed browser updates](updates/README.md) and use the full build script. The application has no Developer ID signature or notarization. See [distribution requirements](BUILDING.md#distribution) before sharing binaries.
