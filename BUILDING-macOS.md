# Building Nostreka on Apple silicon

Run `./build-macos.sh` from the repository root in a native arm64 shell. The script prepares the [pinned Zen source](zen.rev) with the shared patches and overlay, builds Firefox and packages `Nostreka.app` and a local disk image. It prints the path to the executable.

The verified build used the macOS 27.2 SDK from Xcode, Git, Bash, Node.js 22 with npm, Python 3.12, rustup, GNU tar (`gtar`), XZ, GNU Make (`gmake`) and Zstandard. Check that `python3` and `node` resolve to the intended versions. Rustup selects Zen’s pinned Rust toolchain. Allow space for the source, compiler tools and output. The first build used about 21 GiB in total.

## Package the service

The Node 22 version above applies to the browser build only. For the [service build](BUILDING.md#nostreka-ai-service), switch to Node.js 24.13.1 or later with npm 11 and pnpm and supply the pinned Seszat release files. On Apple silicon run `./build-seszat.sh --package` and then `./package.sh` for the combined disk image.

On Linux x64, `SESZAT_TARGET=darwin-arm64 ./build-seszat.sh --package` builds `nostreka-ai-darwin-arm64.tar.gz` and stages it under `build/packlab/darwin-arm64/seszat/`. Use `SESZAT_TARGET=darwin-arm64 ./build-seszat.sh --restage` after product-only edits. To build the disk image, copy the archive and its `.sha256` sidecar into `build/archives/` on the Mac at the same revision and run `./package.sh` there. It signs the nested executables and app and verifies the image. The archive also runs on its own without the browser.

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
