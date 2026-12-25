# Building the Linux Browser worker

Build as an unprivileged x86-64 user. The reference builder is Ubuntu 22.04.5
with glibc 2.35, GCC 11.4.0, GNU binutils 2.38, GNU tar 1.34, gzip 1.10,
bsdtar 3.6.0, dpkg-deb, Git, Bash and Node 26.15.1. Use the same toolchain
for byte-for-byte rebuilds. Qualification also needs gpgv, bubblewrap,
unprivileged user and network namespaces, DejaVu Sans and Firefox's Linux
dependencies (see the [setup checks](../host/src/browser/setup.rs)).

## Prepare the inputs

From the repository root, run the following command with a writable cache
and a fresh output directory.

```sh
bash browser/prepare-worker.sh cache packaged
```

The first run downloads missing inputs with curl over HTTPS. Every run checks
the bytes against [worker-inputs.sha256](worker-inputs.sha256) before
extraction. With a populated cache the entire build works offline. The script
extracts packages into temporary directories without installing anything.

The pinned inputs are python-build-standalone CPython 3.13.18 (20261215),
libjxl 0.13.0 for Ubuntu 22.04, Highway's license and Ubuntu packages for
libdeflate, LZ4, Brotli and the GCC runtime. The full Python archive supplies
the license files for its statically linked components. The worker omits the
SDK, pip, Berkeley DB and GUI and terminal extensions. When updating pins,
verify the upstream GitHub release asset digests and Ubuntu signed package
indices, review notices and source obligations, then repeat qualification.

## Assemble offline

Use a clean Remote Tabs checkout or a plain tar file made by
`git -C remote-tabs archive REVISION > remote-tabs.tar`. For a checkout,
omit `remoteTabs.sha256` and set `remoteTabs.path` to the checkout. For an
archive, pin its SHA-256 from the trusted export and its full Git commit.
Paths are relative to `BUILD.json`. These example digests correspond to the
reference toolchain and the specified Remote Tabs revision.

```json
{
  "remoteTabs": {
    "path": "remote-tabs.tar",
    "revision": "3a6a8b2575386d4aa681438d4bc61779576fa979",
    "sha256": "71604a5ff3547e15b31fae6502c810058bb12d26018598ccd20f96f4e79d2e90"
  },
  "python": {
    "path": "packaged/python.tar.gz",
    "sha256": "30f611778669ddc43399d2ef62475b6692c676841da8d40d7cdd87c01eaac2fb"
  },
  "native": {
    "path": "packaged/native.tar.gz",
    "sha256": "6a6541806ee3e4c6e4408d6cc8e35e894cf4e4681437194a8a42b6f4364820cd"
  }
}
```

```sh
node browser/assemble-worker.mjs BUILD.json inputs
```

The assembler compiles `libpixels.so` and `libconfine.so` from the pinned
source, walks ELF dependencies including Python extensions, adds dynamically
loaded LZ4 and checks the glibc baseline. It creates `inputs/worker/` only on
success. `worker/NOTICES` records the revision, input hashes, licenses and
attribution. Use a fresh worker directory each time.

## Qualify with Mozilla Firefox

Place Mozilla's original `firefox-VERSION.tar.xz` for `linux-x86_64/en-US`,
`SHA512SUMS` and `SHA512SUMS.asc` from the same release in `inputs/`.
Set `MOZILLA_RELEASE_KEYRING` to a separately trusted keyring and
`NOSTREKA_AI_UPDATE_KEY` to the expected Ed25519 public key file.
For local tests use a throwaway key pair. Keep the signing key outside
the input and output trees. This example `SPEC.json` is for testing only.

```json
{
  "build": 1,
  "ai": {
    "min": 53,
    "max": 54
  },
  "workerUrl": "https://github.com/nostreka/remote-tabs/releases/download/local-test/worker.tar.gz",
  "firefoxVersion": "162.0.2"
}
```

```sh
NOSTREKA_AI_SIGNING_KEY=/path/to/private-key.pem node browser/runtime-release.mjs sign SPEC.json inputs dist
node browser/runtime-release.mjs verify SPEC.json inputs dist
```

Both commands verify Mozilla's signed SHA-512 checksum, inspect the packaged
worker after extraction and import the service with its relocated interpreter.
An offline sandbox checks the bundled libraries, LZ4 round trip, JPEG XL
encoding, Firefox version, PNG frames, pointer input, masked password input
and the Firefox content sandbox. A native paste must both insert text and
provide it to the site's paste handler. Split one-time-code forms rely on
that handler. [Firefox 153 ESR](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_153_9_0esr_RELEASE/editor/libeditor/EditorBase.cpp#L2211-L2217)
omits this data for text inputs. [Firefox 162](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_162_0_2_RELEASE/editor/libeditor/EditorBase.cpp#L2384-L2405)
provides it without using the system clipboard.

Verify again without access to the private key. To check reproducibility, repeat in fresh directories
with the same inputs and key. Compare the worker archive and `latest.json`
with `cmp`.

These commands only create local files. The target needs the system
dependencies checked by setup and the AI package's Node runtime. It needs
no compiler, SDK or system Python. Firefox stays at Mozilla. See
[RELEASING.md](../RELEASING.md#browser-runtime-for-remote-tabs) for the
release sequence and managed image staging.

## Try a new Firefox

A [daily workflow](../.github/workflows/firefox-release.yml) tries each new
stable Firefox with the published worker and prepares a branch or a report.
To try a version yourself, including a beta, name it. This only prints what
the workflow would open. Dispatching the workflow with a version does the same.

```sh
node browser/firefox-release.mjs 163.0b7
```

Besides the qualification tools above, it needs curl, GnuPG, Git 2.49 or later,
GCC, Make, the libdeflate headers, LZ4 and Pillow, because it also runs the test
suites from the worker's Remote Tabs revision. The primary Mozilla key is
pinned by its fingerprint in [firefox-release.mjs](firefox-release.mjs).
