# Building Nostreka

Use a native Linux x86-64 or Apple silicon machine. These scripts create local development builds. Each component can run on its own.

```sh
git clone https://github.com/nostreka/nostreka.git
cd nostreka
```

To build this browser, check out `v0.1.0-alpha.50`. The [Nostreka AI release](https://github.com/nostreka/nostreka/releases/tag/ai-v0.1.0-alpha.76) uses `ai-v0.1.0-alpha.76` (build 1045) and pins Seszat 1.2.47.

## Browser

On Linux, install Git, Bash and Docker. Allow at least 40 GiB of free space for the generated source tree, caches, toolchain and object files. Run `./build.sh`. On an Apple silicon Mac, follow [the Mac build instructions](BUILDING-macOS.md) and run `./build-macos.sh`. Each command prints the browser executable path. `./run.sh` starts this browser without agent support.

`./build.sh --prepare` uses Bash, Python 3.9+ and Git to prepare the [pinned Zen revision](zen.rev), apply the [patches](patches) and copy the [overlay](overlay). It downloads the pinned [Remote Tabs](https://github.com/nostreka/remote-tabs) sources once and adds their page script. It also takes Mozilla’s Polish texts from [firefox-l10n](https://github.com/mozilla-l10n/firefox-l10n) at the commit that Zen pins. Zen’s own Polish texts come from its tree, with our changes in the patches. Both platforms exclude Zen’s Nucleo and SF SVGs and use the overlay’s icon manifest. The full build uses Zen’s Surfer to obtain the Firefox release and import Zen’s changes. Mozilla’s tools compile and package the browser. After import, run `python3 -B test/browser-icons.py` to check that the manifest preserves every upstream icon URL on Linux and macOS.

Edit the inputs in this repository. Generated sources and caches live under `build/`. Every run restores the generated sources first, then applies the current patches and overlay. If you edited a generated file, find it in Git under `refs/nostreka/previous` in the same checkout. ccache lets later builds reuse unchanged code.

## Seszat release inputs

Use Bash, Python 3.9+ and curl to download the pinned Seszat release, Nostreka Tasks and [Remote Tabs](https://github.com/nostreka/remote-tabs) for the browser client and the optional host.

```sh
./build-seszat.sh --upstream
```

The script checks the source archive and the contracts, SDK and server packages against [the pinned manifest](seszat/SHA256SUMS) before copying all four files and `SHA256SUMS` to `upstream/`. It also verifies the [Tasks release](tasks/SHA256SUMS) and the [Remote Tabs source archive](client/remote-tabs.sha256). Both the client and host bundle the viewer from this archive. Run `--upstream` again to repair a damaged download. Set `SESZAT_INPUTS` to use another directory throughout the build. When a different release already occupies that directory, the scripts keep the additional release under `by-manifest/` beside the original manifest.

### Share inputs across local checkouts

Use the same two absolute paths in each checkout. Choose directories on local storage writable only by trusted builders. The build runs code from the cache, and its checksums detect damage but cannot authenticate the writer.

```sh
export SESZAT_INPUTS="$HOME/.cache/nostreka/upstream"
export NOSTREKA_BUILD_CACHE="$HOME/.cache/nostreka/build"
./build-seszat.sh --upstream
```

`SESZAT_INPUTS` shares pinned downloads. `NOSTREKA_BUILD_CACHE` shares a shallow Git repository for each pinned Zen commit and the three standalone Seszat packages for each set of [engine inputs](seszat/inputs.sh), builder, target and Node.js, npm and pnpm versions. Without it, checkouts share engine packages in `~/.cache/nostreka/build` and Zen fetches directly from upstream. Each checkout owns its writable sources, dependencies, runtime and browser outputs. A warm package build still stages a fresh runtime. Run `python3 -B test/build-cache.py` to check reuse and recovery with local fixtures.

## Nostreka AI service

Prepare the [Seszat release inputs](#seszat-release-inputs). Install tar, patch, Python 3.9+, Rust (`cargo`, `rustc` and `rust-docs`), Node.js 24.13.1 or later, npm 11 and pnpm 12.14.0 outside the browser build container. Use glibc on Linux.

```sh
./build-seszat.sh --package
./run.sh --headless /path/to/project
```

`--smoke` tests the original release packages separately. `--prepare` extracts the source, applies [the standalone provider changes](seszat/standalone.patch) and installs frozen dependencies under `build/packlab/engine`, even on a cache hit. The default command builds or reuses matching contracts, SDK and server packages and stages the native runtime in `build/seszat/`. It uses [locked runtime dependencies](seszat/tools/package-lock.json) and checks Node.js 26.14.0 against the official executable digest. The standalone host includes the Claude driver and usage reader. They register at startup when the host finds the [locally installed Claude Agent SDK](HOST.md#use-a-local-claude-code-installation). The host package excludes the Claude Code CLI, the Claude and Cursor SDKs and the Cursor driver.

`--package` also writes `nostreka-ai-<platform>.tar.gz` (`linux-x64` or `darwin-arm64`) and a SHA-256 sidecar to `build/archives/`. This single archive holds Seszat, Tet, the web app, the Connect operator and Node. Extract it, enter `nostreka-ai/` and run `./nostreka-ai --help`. None of its commands needs a browser or system Node. See [running the service](HOST.md#run-the-service-without-the-browser).

Staging runs `npm ci` with [the client lockfile](client/package-lock.json). [The view builder](client/build-view.js) bundles the shared desktop and web conversation UI, fonts and `client/NOTICES`. Run `./build-seszat.sh --restage` after changing the client or its dependencies, the local session, shared modules, Tet, web app, operator or bundled guides. This updates `build/seszat/` without rebuilding the engine. Run `--package` when you need the archive. A change to the [engine inputs](seszat/inputs.sh) listed by `bash seszat/inputs.sh --engine` requires `--package`. Changes to browser chrome, including `NostrekaConnect.sys.mjs`, also require a browser rebuild.

## Browser package

Build the browser and stage the conversation client for the same platform. The client uses tar, Rust (`cargo`, `rustc` and `rust-docs`), Node.js 24.13.1 or later, npm 11, Python 3.9+, the `seszat-sdk` and `seszat-contracts` archives and the pinned Remote Tabs archive from the [release inputs](#seszat-release-inputs). It verifies all three files before bundling. The server and its source are unnecessary for this step.

```sh
./build-seszat.sh --client
./package.sh
```

The first command writes `build/nostreka-client/` and `build/archives/nostreka-client-<platform>.tar.gz`. The second checks the client, stages it alongside Gecko and creates a Linux tarball or Mac disk image and a SHA-256 checksum. The browser has its own Node executable, SDK, transport and conversation view. It can connect to an existing service without installing one.

To enable the [in-browser installer](HOST.md#install-nostreka-ai), also run `./build-seszat.sh --package` before `./package.sh`. Leave the matching host archive and checksum in `build/archives/`. Packaging verifies the host inputs and puts its checksum in the browser. Distribute the host archive separately. For a client-only build, keep the host archive outside that directory.

Check the checksum in that directory with `sha256sum -c <filename>.sha256` on Linux or `shasum -a 256 -c <filename>.sha256` on macOS. A sidecar alone cannot authenticate a download. The development Mac app uses an ad hoc signature.

- On Linux, extract the tarball to a directory you own and run `nostreka/nostreka`. The client requires `libatomic.so.1`. The optional local host also needs `libvulkan.so.1` for the Vulkan transcription backend.
- On macOS, copy `Nostreka.app` from the disk image to a writable application directory before opening it.

To update a test installation, quit all browser windows and replace the old application at the same path. Avoid merging two sets of application files. The browser profile, installed host and conversation history live outside the application. Reopen the browser and check the version and profile in `about:support`. For [signed browser updates](updates/README.md), configure the manifest base URL and public signing certificate before building the first installation.

## Update Zen

1. Choose a stable [Zen release](https://github.com/zen-browser/desktop/releases) and put the full commit ID in [zen.rev](zen.rev).
2. Review [the branding patch](patches/identity.patch) against the new `surfer.json`. Surfer can choose a newer release candidate for custom brands when both are present. Update [the Firefox source checksum](overlay/nostreka/firefox.sha512) from Mozilla’s `SHA512SUMS` for the intended release.
3. Run `./build.sh --prepare`. Resolve conflicts and check the overlay against the new tree. Rebuild the browser, then run `./package.sh` with the current client archive.
4. On Linux, run `./build.sh --test` after `./build.sh`. It runs the Zen and Nostreka browser chrome mochitests headlessly in the build container and exits nonzero on failure.

## Distribution

For a signed release, configure the [browser update channel](updates/README.md) before building either platform. Use `./package.sh --release` in a trusted packaging job to produce the signed full MAR, then `./package.sh --installer` to pack the installer from the same staged image. On Apple silicon this requires [Developer ID and notarization](BUILDING-macOS.md#release-signing). Keep signing credentials out of build and pull request jobs.

Build from a clean release commit. Run the matching command from that commit for each component you distribute. Publish its source archive and SHA-256 checksum from `build/archives/` alongside the binaries.

- For Nostreka AI, run `python3 sources.py --ai`. Check that `nostreka-ai-<commit>-source.tar` matches the name in `nostreka-ai/NOTICE`. This step requires no browser build.
- For the browser, run `python3 sources.py` after building the browser. Check that `nostreka-<commit>-source.tar` matches the name in `nostreka-client/NOTICE` and that the commit matches `SourceStamp` in the packaged `application.ini`.

Both archives include the committed tree with the standalone Seszat patch. Their `upstream/` directories contain the verified Seszat release files and manifest, the Remote Tabs source archive and the checksum-verified lamejs source. The browser archive also includes the pinned Zen tree, verified Firefox source and Mozilla’s Polish texts. Set `SESZAT_INPUTS` as for the service build when the release files are outside `upstream/`.

To build from an unpacked archive, export `NOSTREKA_REVISION` with the 40-character commit from its name before running the build commands above. Browser preparation uses tar and gzip to unpack `upstream/zen-<Zen revision>.tar.gz`, which retains upstream notices and omits the excluded SVGs. It creates a local commit in the generated directory for Surfer. After preparation, you can copy the included Firefox tarball into `build/zen-<Zen revision>/.surfer/engine/`. Dependencies and toolchains still require network access.

### Earlier browser sources

For the code, patches and notices from an older browser, download the Git tag for your version. These archives preserve the source code without republishing the original icon sets.

- [0.1a2](https://github.com/nostreka/nostreka/archive/refs/tags/v0.1.0-alpha.2.tar.gz), [0.1a3](https://github.com/nostreka/nostreka/archive/refs/tags/v0.1.0-alpha.3.tar.gz) and [0.1a4](https://github.com/nostreka/nostreka/archive/refs/tags/v0.1.0-alpha.4.tar.gz) use [Seszat 1.2.5](https://github.com/nostreka/seszat/releases/tag/v1.2.5).
- [0.1a5](https://github.com/nostreka/nostreka/archive/refs/tags/v0.1.0-alpha.5.tar.gz) uses [Seszat 1.2.8](https://github.com/nostreka/seszat/releases/tag/v1.2.8).

All four versions share the Firefox 162.0, Zen and lamejs sources in `upstream/` in the [0.1a6 source archive](https://github.com/nostreka/nostreka/releases/download/v0.1.0-alpha.6/nostreka-b0acad7e48991a9c096b9e038212b7cfc1c8b5c7-source.tar) ([SHA-256](https://github.com/nostreka/nostreka/releases/download/v0.1.0-alpha.6/nostreka-b0acad7e48991a9c096b9e038212b7cfc1c8b5c7-source.tar.sha256)). The Zen archive preserves the code and notices and omits the Nucleo and SF SVG files. The replacement artwork and icon manifest are in the [0.1a6 overlay](https://github.com/nostreka/nostreka/tree/v0.1.0-alpha.6/overlay/src/browser/themes/shared/zen-icons). Check the four Seszat downloads against `seszat/SHA256SUMS` from your browser tag.

### Replacing a media library

The host loads `@breezystack/lamejs` from disk. To test a modified build of that library, replace the compiled files under `node_modules/@breezystack/lamejs/` in an extracted runtime before signing or packaging. Include your modified source and build instructions with any redistribution.

Preserve the [T3 MIT notice](seszat/T3-LICENSE), third-party licenses and attributions. Packaging adds the [werift MIT license](seszat/werift-LICENSE) from [the upstream source for 0.29.4](https://github.com/shinyoshiaki/werift-webrtc/blob/9d821491371cfac409bce57d607f5481d2bc3407/LICENSE) alongside its libwebrtc notices, adds the [1Password SDK MIT license](seszat/1password-LICENSE) from [the upstream source for 0.6.0](https://github.com/1Password/onepassword-sdk-js/blob/2dffe693a8155a67b0163fd82fcc12dd40ccf096/LICENSE) and applies [our transport patch](seszat/werift.patch). After changing the werift version, check the patch against its congestion control and measure a direct connection again. Review the [Nostreka trademark policy](TRADEMARK.md) and the [upstream branding rules](https://github.com/pingdotgg/t3code/blob/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff/TRADEMARK.md) before sharing a build.
