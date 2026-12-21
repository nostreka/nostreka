# Building the Browser worker

Run `node browser/assemble-worker.mjs BUILD.json INPUTS` as an unprivileged user in a pinned Linux x86-64 build environment with glibc 2.35, Node, Git, a C11 compiler, GNU binutils and bsdtar. Use the same toolchain for rebuilds. The tool works offline and creates `INPUTS/worker/` only after successful assembly. Use an empty destination for each worker.

Supply the following values in `BUILD.json`. Paths are relative to that file. Replace the placeholders with independently verified revisions and digests.

```json
{
  "remoteTabs": { "path": "remote-tabs", "revision": "<full commit SHA>" },
  "python": { "path": "python.tar.gz", "sha256": "<archive SHA-256>" },
  "native": { "path": "native.tar.gz", "sha256": "<archive SHA-256>" }
}
```

- **Remote Tabs** must be a clean checkout at the named commit with the Browser service, native encoder source, offline fixture and license.
- **Python** must contain a relocatable CPython 3.11+ runtime rooted at `python/`, including `bin/python3`, `lib/` and a UTF-8 `NOTICES` file covering Python and its bundled components. Supply a runtime-only tree without caches, absolute links or build paths.
- **Native** must contain `native/include/` with libdeflate and JPEG XL 0.11+ headers, `native/lib/` with the linker names `libdeflate.so` and `libjxl.so`, and the actual libraries under their ELF SONAMEs. Include `liblz4.so.1` and every non-glibc dependency, including those of Python extensions and JPEG XL. For each bundled non-Python SONAME supply its complete UTF-8 license and attribution at `native/notices/<SONAME>`. Relative links inside the archive may share a notice. Check redistribution rights and any source obligations before release.

The assembler builds `libpixels.so` from the pinned source and follows `DT_NEEDED` recursively. It also bundles LZ4, which Python loads dynamically. It records the input identifiers and notices in `worker/NOTICES`.

## Release qualification

The existing `node browser/runtime-release.mjs sign|verify SPEC.json INPUTS OUTPUT` commands consume this tree or its packaged archive. Supply `build`, `ai.min`, `ai.max`, `workerUrl` and `firefoxVersion` in the release spec. Put Mozilla’s original `firefox-VERSION.tar.xz`, `SHA512SUMS` and `SHA512SUMS.asc` in `INPUTS/`. Configure trusted key paths through `MOZILLA_RELEASE_KEYRING`, `NOSTREKA_AI_UPDATE_KEY` and, for signing, `NOSTREKA_AI_SIGNING_KEY`.

Use a builder with GNU tar, gpgv, bubblewrap and Firefox’s native dependencies. Both modes inspect the extracted libraries, load the service with the relocated interpreter and run the offline Firefox fixture. The release tool produces local files only. No compiler, SDK or system Python is needed on the target.
