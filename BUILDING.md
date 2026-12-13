# Building Nostreka

Use a native Linux x86-64 or Apple silicon machine. These scripts create local development builds. Each component can run on its own.

```sh
git clone https://github.com/i-kacba/nostreka.git
cd nostreka
```

## Browser

On Linux, install Git, Bash and Docker. Allow at least 40 GiB of free space for the generated source tree, caches, toolchain and object files. Run `./build.sh`. On an Apple silicon Mac, follow [the Mac build instructions](BUILDING-macOS.md) and run `./build-macos.sh`. Each command prints the browser executable path. `./run.sh` starts this browser without agent support.

`./build.sh --prepare` needs only Bash and Git. It checks out the [pinned Zen revision](zen.rev), applies the [patches](patches) and copies the [overlay](overlay). The full build uses Zen’s Surfer to obtain the Firefox release and import Zen’s changes. Mozilla’s tools compile and package the browser.

Edit the inputs in this repository. Generated sources and caches live under `build/`. If a patch no longer applies to a generated checkout, first preserve any local edits there. Move that checkout aside and run preparation again.

## Conversation host

Install npm using Node.js 22 or newer and have Git, a C/C++ toolchain and Python 3.9 or later on your path. For a standalone package, install Cargo and Rust 1.95 or later. These commands run on the build machine, outside the browser’s Docker image. On Linux use a glibc system. Debian 12 (glibc 2.36) is the baseline for testing packages.

The build installs Node.js 26.14.0 and pnpm 12.26.0 under `build/node-tools` from the [tool lockfile](seszat/tools/package-lock.json). It checks the Node executable against `bin/node` in the corresponding [official distribution](https://nodejs.org/dist/v26.14.0/).

```sh
./build-seszat.sh
./run.sh /path/to/project
```

The build pins [T3 Code](seszat/t3.rev), applies the [Seszat changes](seszat) and builds the standalone server and conversation view. `./build-seszat.sh --prepare` checks out the sources and installs their locked development dependencies. See [running a local host](HOST.md) for projects, credentials and client lifetime.

## Combined package

After building the browser, run these two commands.

```sh
./build-seszat.sh --package
./package.sh
```

The first command packages the local host, including Node.js and the native resource monitor. The standalone host uses the T3 lockfile for runtime dependencies and leaves out the Claude and Cursor SDKs and drivers. This does not change any separately running conversation host.

The second command checks the host archive against its inputs and produces a Linux tarball or Mac disk image and a SHA-256 checksum under `build/archives/`. Rebuild the host if the check fails. A browser-only update can reuse the existing host archive.

Check the checksum in that directory with `sha256sum -c <filename>.sha256` on Linux or `shasum -a 256 -c <filename>.sha256` on macOS. This checks local file integrity. It cannot authenticate a download. The Mac app is signed ad hoc and has no notarization.

- On Linux, extract the tarball to a directory you own and run `nostreka/nostreka`. The host needs system `libatomic.so.1` and `/usr/bin/python3` with `os.pidfd_open`. The optional Vulkan backend for transcription needs `libvulkan.so.1`. Build-machine libraries can affect native host components, so check the finished package on the oldest system you support.
- On macOS, copy `Nostreka.app` from the disk image to a writable application directory before opening it. The host uses `/usr/bin/python3` from the Command Line Tools.

With a combined package, launching the browser also starts or reconnects to [Seszat](HOST.md). The browser profile and conversation history live outside the application. To update a test installation, quit all browser windows, unpack the new build separately and replace the old application at the same path. Avoid merging two sets of application files. A running host keeps executing its existing version until it next starts. Reopen the browser and check the version and profile in `about:support`.

For [signed browser updates](updates/README.md), configure the update host and public signing certificate before building the first installation. The same channel updates the browser and the bundled host.

## Update Zen

1. Choose a stable [Zen release](https://github.com/zen-browser/desktop/releases) and put the full commit ID in [zen.rev](zen.rev).
2. Review [the branding patch](patches/identity.patch) against the new `surfer.json`. Surfer can choose a newer release candidate for custom brands when both are present. Update [the Firefox source checksum](overlay/nostreka/firefox.sha512) from Mozilla’s `SHA512SUMS` for the intended release.
3. Run `./build.sh --prepare`. Resolve conflicts and check the overlay against the new tree. Rebuild the browser, then run `./package.sh` with the current host archive.
4. Launch alongside Zen using an isolated profile. Check ordinary navigation, pinned tabs, Spaces and Split View. Test replacing an older build at its original path and reconnecting to its existing host.

## Distribution

Build from a clean release commit. After building both components, run `python3 sources.py` from the same commit. It writes `build/archives/nostreka-<commit>-source.tar` and a SHA-256 checksum. Check that the commit matches `SourceStamp` in the packaged `application.ini` and the archive name in `seszat/NOTICE`. Provide this archive alongside the binaries.

The archive contains the committed files, including all patches, and an `upstream/` directory with the original Zen, Firefox and T3 sources and the LGPL library sources. The script reads Zen and T3 from the pinned Git objects, verifies the cached Firefox source and downloads the four library archives by checksum. It excludes local configuration, signing keys, build products and profiles.

To build from an unpacked archive, set `NOSTREKA_REVISION` to the 40-character commit from its name before running the build commands above. The scripts use the network for Git checkouts, dependencies and toolchains. You can copy the included Firefox tarball into `build/zen-<Zen revision>/.surfer/engine/` after preparation.

### Replacing a media library

The web client imports `heic-to/csp`. Its source includes the build recipe for libheif and libde265. The host loads `@breezystack/lamejs` from disk. To use a modified library, build it from the supplied source, run `./build-seszat.sh --prepare` and use [pnpm patch](https://pnpm.io/cli/patch) in `build/seszat` to replace the package’s compiled files. Commit the patch to the generated workspace with `pnpm patch-commit`. Run `./build-seszat.sh --package` and `./package.sh` again from the Nostreka root. Keep the patch and lockfile changes with any distribution of your build.

Preserve the [T3 MIT notice](seszat/T3-LICENSE), third-party licenses and attributions. Review the [Nostreka trademark policy](TRADEMARK.md) and the [upstream branding rules](https://github.com/pingdotgg/t3code/blob/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff/TRADEMARK.md) before sharing a build.
