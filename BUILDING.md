# Building Nostreka

The development build targets Linux x86-64. You need Git, Bash, Docker and enough free space for a full Firefox build.

```sh
git clone https://github.com/i-kacba/nostreka.git
cd nostreka
./build.sh
```

The script prints the path to the executable. Generated files and the build cache live under `build/`.

## Inspect the source

Run `./build.sh --prepare` to fetch the [pinned Zen revision](zen.rev), apply [patches](patches) and copy the [overlay](overlay) into the generated checkout. This step only requires Bash and Git.

The full build runs Zen’s Surfer tool in Docker to prepare Firefox. Mozilla’s build tools compile and package the browser. Edit the patches and overlay in this repository. Changes made directly in the generated checkout can be lost when preparing sources again.

## Update Zen

1. Choose a stable [Zen release](https://github.com/zen-browser/desktop/releases) and put its full commit ID in [zen.rev](zen.rev).
2. Run `./build.sh --prepare`. Resolve patch conflicts and compare the overlay with the new tree.
3. Build and launch alongside Zen. Check the profile path in `about:support`, then try a new tab, a pinned tab, a split and a restart.

## Distribution

When distributing an executable, tell recipients where to obtain the corresponding MPL-covered source, including the exact Firefox and Zen inputs and your modifications. Preserve required license and attribution notices. Review the [trademark policy](TRADEMARK.md) before distributing a modified build.
