# Building Nostreka

Use a native Linux x86-64 or Apple silicon machine. These scripts create local development builds. Each component can run on its own.

```sh
git clone https://github.com/nostreka/nostreka.git
cd nostreka
```

## Browser

On Linux, install Git, Bash and Docker. Allow at least 40 GiB of free space for the generated source tree, caches, toolchain and object files. Run `./build.sh`. On an Apple silicon Mac, follow [the Mac build instructions](BUILDING-macOS.md) and run `./build-macos.sh`. Each command prints the browser executable path. `./run.sh` starts this browser without agent support.

`./build.sh --prepare` needs only Bash and Git. It checks out the [pinned Zen revision](zen.rev), applies the [patches](patches) and copies the [overlay](overlay). The full build uses Zen’s Surfer to obtain the Firefox release and import Zen’s changes. Mozilla’s tools compile and package the browser.

Edit the inputs in this repository. Generated sources and caches live under `build/`. If a patch no longer applies to a generated checkout, first preserve any local edits there. Move that checkout aside and run preparation again.

## Nostreka AI service

Use Bash, patch, Python 3.9+, Node.js 24.13.1 or later, npm 11 and pnpm outside the browser build container. Use glibc on Linux.

The build requires the original Seszat source archive, contracts, SDK and server packages listed in [the pinned manifest](seszat/SHA256SUMS), plus their `SHA256SUMS` file. These release archives are currently private. Put the files in `upstream/` or set `SESZAT_INPUTS` to their directory. The build compares the manifest and verifies every file.

```sh
./build-seszat.sh --package
./run.sh --headless /path/to/project
```

`--smoke` tests the original release packages separately. `--prepare` extracts the source, applies [the standalone provider changes](seszat/standalone.patch) and installs frozen dependencies under `build/packlab/<platform>/engine`. The default command also builds matching contracts, SDK and server packages and stages the native runtime in `build/seszat/`. It uses [locked runtime dependencies](seszat/tools/package-lock.json) and checks Node.js 26.14.0 against the official executable digest. The standalone build omits the Claude and Cursor SDKs and drivers.

`--package` also writes `nostreka-ai-<platform>.tar.gz` (`linux-x64` or `darwin-arm64`) and a SHA-256 sidecar to `build/archives/`. This single archive holds Seszat, Tet, the web app, the Connect operator and Node. Extract it, enter `nostreka-ai/` and run `./nostreka-ai --help`. None of its commands needs a browser or system Node. See [running the service](HOST.md#run-the-service-without-the-browser).

Staging runs `npm ci` with [the client lockfile](client/package-lock.json). [The view builder](client/build-view.js) bundles the shared desktop and web conversation UI, fonts and `client/NOTICES`. Run `./build-seszat.sh --restage` after changing the client or its dependencies, the local session, shared modules, Tet, web app, operator or bundled guides. This refreshes the archive without rebuilding the engine. A change to the [engine inputs](seszat/inputs.sh) listed by `bash seszat/inputs.sh --engine` requires `--package`. Changes to browser chrome, including `NostrekaConnect.sys.mjs`, also require a browser rebuild.

## Combined package

After building the browser and the matching `nostreka-ai` archive, run `./package.sh` on the target platform. It checks the archive and its inputs and produces a Linux tarball or Mac disk image and a SHA-256 checksum under `build/archives/`. A browser-only update can reuse the existing service archive.

Check the checksum in that directory with `sha256sum -c <filename>.sha256` on Linux or `shasum -a 256 -c <filename>.sha256` on macOS. This checks local file integrity. It cannot authenticate a download. The Mac app is signed ad hoc and has no notarization.

- On Linux, extract the tarball to a directory you own and run `nostreka/nostreka`. The host needs system `libatomic.so.1` and `/usr/bin/python3` with `os.pidfd_open`. The optional Vulkan backend for transcription needs `libvulkan.so.1`. Build-machine libraries can affect native host components, so check the finished package on the oldest system you support.
- On macOS, copy `Nostreka.app` from the disk image to a writable application directory before opening it. The host uses `/usr/bin/python3` from the Command Line Tools.

In a combined package, the local service is [off until you turn it on](HOST.md#start-a-conversation). After that, launching the browser also starts or reconnects to it. The browser profile and conversation history live outside the application. To update a test installation, quit all browser windows, unpack the new build separately and replace the old application at the same path. Avoid merging two sets of application files. A running host keeps executing its existing version until it next starts. Reopen the browser and check the version and profile in `about:support`.

For [signed browser updates](updates/README.md), configure the update host and public signing certificate before building the first installation. The same channel updates the browser and the bundled host.

## Update Zen

1. Choose a stable [Zen release](https://github.com/zen-browser/desktop/releases) and put the full commit ID in [zen.rev](zen.rev).
2. Review [the branding patch](patches/identity.patch) against the new `surfer.json`. Surfer can choose a newer release candidate for custom brands when both are present. Update [the Firefox source checksum](overlay/nostreka/firefox.sha512) from Mozilla’s `SHA512SUMS` for the intended release.
3. Run `./build.sh --prepare`. Resolve conflicts and check the overlay against the new tree. Rebuild the browser, then run `./package.sh` with the current service archive.
4. Launch alongside Zen using an isolated profile. Check ordinary navigation, pinned tabs, Spaces and Split View. Test replacing an older build at its original path and reconnecting to its existing host.

## Distribution

Build from a clean release commit. After building both components, run `python3 sources.py` from the same commit. It writes `build/archives/nostreka-<commit>-source.tar` and a SHA-256 checksum. Check that the commit matches `SourceStamp` in the packaged `application.ini` and the archive name in `seszat/NOTICE`. Provide this archive alongside the binaries.

The source archive includes the committed tree with the standalone Seszat patch. Its `upstream/` directory contains the pinned Zen tree, verified Firefox source, verified Seszat release files and manifest, and checksum-verified lamejs source. Set `SESZAT_INPUTS` as for the service build when the release files are outside `upstream/`.

To build from an unpacked archive, set `NOSTREKA_REVISION` to the 40-character commit from its name before running the build commands above. The scripts use the network for Git checkouts, dependencies and toolchains. You can copy the included Firefox tarball into `build/zen-<Zen revision>/.surfer/engine/` after preparation.

### Replacing a media library

The host loads `@breezystack/lamejs` from disk. To test a modified build of that library, replace the compiled files under `node_modules/@breezystack/lamejs/` in an extracted runtime before signing or packaging. Include your modified source and build instructions with any redistribution.

Preserve the [T3 MIT notice](seszat/T3-LICENSE), third-party licenses and attributions. Review the [Nostreka trademark policy](TRADEMARK.md) and the [upstream branding rules](https://github.com/pingdotgg/t3code/blob/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff/TRADEMARK.md) before sharing a build.
