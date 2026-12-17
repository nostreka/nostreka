# Nostreka on macOS with Homebrew

Install Nostreka on Apple silicon Macs from the [`nostreka/homebrew-tap`](https://github.com/nostreka/homebrew-tap) tap:

```sh
brew install --cask nostreka/tap/nostreka
```

The cask installs the signed, notarized `Nostreka.app` into `/Applications` and exposes the `nostreka` command wrapper. Subsequent browser updates are applied automatically by Nostreka’s signed MAR updater (`auto_updates true`).

To set up local agents after opening Nostreka, open **Fleet → Hosts → This computer** and enable Nostreka AI. The browser downloads, verifies and keeps Nostreka AI up to date automatically.

For headless or additional computers without the browser, see [HOST.md](../HOST.md#install-nostreka-ai).
