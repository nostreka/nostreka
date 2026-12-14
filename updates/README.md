# Signed browser updates

Default builds have Gecko’s updater disabled. To run your own channel, build the first installation and every subsequent update with the same HTTPS host and public signing certificate. A default build needs a manual replacement to join the channel.

## Build the first installation

Follow [Building Nostreka](../BUILDING.md). Provide a host name with an optional port and an absolute path to the public RSA-4096 X.509 certificate in DER format. Run these commands in Bash, substituting your own values.

```bash
export NOSTREKA_UPDATE_HOST=updates.example.org
export NOSTREKA_UPDATE_CERT=/path/to/public.der
./build.sh
./build-seszat.sh --client
./package.sh
```

On Apple silicon use `./build-macos.sh` in place of `./build.sh`. Keep the signing key outside the source tree, Docker build and application. The updater pins this one public certificate in both Gecko verification slots. Replacing the signing key requires a transition build signed with the old key or a manual install.

Extract the tarball or copy the app from the disk image to a writable directory. Use a disposable profile for the first check. On macOS these builds use ad hoc code signing, have no notarization and cannot install a privileged update helper.

## Package the next build

Build the new browser with the same environment variables and a later build ID. Rebuild Seszat if it changed. Install XZ, Python 3.9 or later and the NSS tools including `certutil` on the packaging machine. This development workflow uses a separate NSS SQL database with a disposable signing key. Gecko’s `signmar` runs without a password prompt. Keep the database private and remove it after the test.

```bash
NOSTREKA_MAR_DATABASE=/path/to/nss-database \
NOSTREKA_MAR_NICKNAME=browser-updates \
./package.sh --mar
```

Packaging checks the update channel and the certificate embedded in the staged updater. It signs a complete Mozilla Archive (MAR) of the browser and client, verifies the signature and checks that every installed file is present. The normal installer and its checksum are produced too. Nothing is uploaded.

Under `build/archives/updates/browser/<target>/nostreka/` you’ll find a versioned `.mar` and `update.xml`. The target is `Linux_x86_64-gcc3` or `Darwin_aarch64-gcc3`. Serve that directory at the corresponding HTTPS path, with `build/archives/` as the document root. Make the archive available before replacing the manifest. The manifest contains the archive URL, byte length and SHA-512 digest. HTTPS protects the manifest. The installed updater independently verifies the signature on the archive.

## Check the update

Open the older installation and check for updates. After restarting, verify the build ID in `about:support`, the existing profile, saved tabs and an open conversation. If the local service was running, confirm that it kept its version and remained available to another client. [Update the service](../HOST.md#storage-and-updates) separately.

For a separate rejection test, sign a copy of the archive with an unrelated key and serve its matching digest and size in an isolated test channel. The updater should reject the signature with error 19 and leave the installed files unchanged.
