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

Install npm using Node.js 22 or newer and have Git, a C/C++ toolchain, Python 3 and Cargo on your path. These commands run on the build machine, outside the browser’s Docker image. The build downloads a private copy of Node.js 26.14.0 and pnpm 12.26.0 under `build/node-tools`.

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

The first command packages the local host, including Node.js and the native resource monitor. Run it again when the host changes. A browser-only update can reuse the existing host archive. The second command produces a Linux tarball or Mac disk image and a SHA-256 checksum under `build/archives/`.

Check the checksum in that directory with `sha256sum -c <filename>.sha256` on Linux or `shasum -a 256 -c <filename>.sha256` on macOS. This checks local file integrity. It cannot authenticate a download. The Mac app is signed ad hoc and has no notarization.

- On Linux, extract the tarball to a directory you own and run `nostreka/nostreka`. The host needs system `libatomic.so.1` and `/usr/bin/python3` with `os.pidfd_open`.
- On macOS, copy `Nostreka.app` from the disk image to a writable application directory before opening it. The host uses `/usr/bin/python3` from the Command Line Tools.

With a combined package, launching the browser also starts or reconnects to [Seszat](HOST.md). The browser profile and conversation history live outside the application. To update a test installation, quit all browser windows, unpack the new build separately and replace the old application at the same path. Avoid merging two sets of application files. A running host keeps executing its existing version until it next starts. Reopen the browser and check the version and profile in `about:support`.

For [signed browser updates](updates/README.md), configure the update host and public signing certificate before building the first installation. The same channel updates the browser and the bundled host.

## Update Zen

1. Choose a stable [Zen release](https://github.com/zen-browser/desktop/releases) and put the full commit ID in [zen.rev](zen.rev).
2. Review [the branding patch](patches/identity.patch) against the new `surfer.json`. Keep the intended Firefox release. Surfer can choose a newer release candidate for custom brands when both are present. Check the release number in the download log.
3. Run `./build.sh --prepare`. Resolve conflicts and check the overlay against the new tree. Rebuild the browser, then run `./package.sh` with the current host archive.
4. Launch alongside Zen using an isolated profile. Check ordinary navigation, pinned tabs, Spaces and Split View. Test replacing an older build at its original path and reconnecting to its existing host.

## Distribution

The updater is disabled unless configured at build time. Before distributing an executable, provide the corresponding MPL-covered source, including the exact Firefox and Zen inputs and all modifications. Preserve the [T3 MIT notice](seszat/T3-LICENSE), third-party licenses and attributions. Review the [Nostreka trademark policy](TRADEMARK.md) and the [upstream branding rules](https://github.com/pingdotgg/t3code/blob/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff/TRADEMARK.md).
