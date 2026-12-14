<!-- SPDX-License-Identifier: MPL-2.0 -->
# Releasing Nostreka

`nostreka-ai` and the desktop browser release independently on GitHub. Everyday
CI uses no secrets; AI release signing runs only in the protected `release`
environment on `main`. Heavy browser builds, Apple Developer ID notarization,
and MAR signing run locally on Linux and Apple Silicon.

## GitHub configuration

- Repository variable `vars.NOSTREKA_AI_UPDATE_KEY_B64` — base64 Ed25519 SPKI
  public key PEM embedded into `main` builds of `nostreka-ai`.
- Environment `release` (`main` only) secret
  `secrets.NOSTREKA_AI_SIGNING_KEY_B64` — base64 Ed25519 PKCS#8 private key PEM
  matching `NOSTREKA_AI_UPDATE_KEY_B64`.

## 1. Everyday CI (`.github/workflows/ci.yml`)

Runs on `pull_request` and `push` to `main` on `ubuntu-latest` (`contents: read`,
no secrets): `./build.sh --prepare`, `./build-seszat.sh --upstream`, `--smoke`,
`--package` and `--client` for `linux-x64` and `darwin-arm64`, Linux startup
and SDK checks, and `*.test.{mjs,js}` if present. On `push` to `main`, it also
embeds `NOSTREKA_AI_UPDATE_KEY` and `NOSTREKA_AI_BUILD=$GITHUB_RUN_NUMBER`,
builds `python3 sources.py --ai`, and uploads `nostreka-ai-release`.

## 2. Releasing `nostreka-ai` (`.github/workflows/release-ai.yml`)

1. Wait for `CI` (`push`) to pass on current `main`.
2. Dispatch **Release Nostreka AI** from `main` (default tag
   `ai-v0.1.0-alpha.2`).
3. The workflow checks remote `main` HEAD and the latest green `push` CI run
   for that exact SHA, downloads `nostreka-ai-release` via `gh run download`,
   signs `nostreka-ai.json` in one secret-bearing step via `ai-release.mjs sign`,
   verifies it without the private key via `ai-release.mjs verify`, publishes
   the prerelease pinned to `GITHUB_SHA`, and reads back every asset against
   the locally computed `SHA256SUMS`.

## 3. Releasing the browser (local builds + GitHub publication)

Build and package both platforms locally from the same green `main` commit
following [`updates/README.md`](updates/README.md) and
[`BUILDING-macOS.md`](BUILDING-macOS.md), plus `python3 sources.py` for the
matching source archive. Collect both platform outputs into one `build/archives/`
directory (`nostreka-<ver>-linux-x64.tar.gz`, `nostreka-<ver>-darwin-arm64.dmg`,
`nostreka-<sha>-source.tar`, their `.sha256` sidecars, and both
`updates/browser/{Linux_x86_64-gcc3,Darwin_aarch64-gcc3}/nostreka/{update.xml,*.mar,*.mar.sha256}`).

Publish the GitHub prerelease and verify live downloads:

```bash
.github/scripts/publish-browser-release.sh release v0.1.0-alpha.2 build/archives
```

Verify the real GitHub redirect with Gecko on an isolated test channel, then
commit both `update.xml` files together to `browser-updates`:

```bash
.github/scripts/publish-browser-release.sh promote v0.1.0-alpha.2 build/archives
```
