<img src="overlay/nostreka/nostreka.svg" alt="" width="64">

# Nostreka

An experimental desktop browser by [Kacper Bąk](https://github.com/i-kacba).

I want to read documentation, ask a coding agent to try an idea and keep reading. When the agent needs me, I want to find the conversation right next to the page I started from. Both should behave like ordinary tabs.

This first step builds a browser with its own Linux profile, name and icon. The local agent and conversation tabs are under development. The browser is based on [Zen 1.26b](https://github.com/zen-browser/desktop/releases/tag/1.26b) and Firefox 162.0. Nostreka is an independent project with no affiliation with Zen or Mozilla.

**Development builds have automatic browser updates disabled.** Use a fresh profile for experiments. Keep using a browser that receives security updates for everyday browsing.

## Build on Linux x86-64

You need Git, Bash, Docker and enough disk space for a full Firefox build. Run the following in a checkout of this repository.

```sh
./build.sh
```

The build downloads the pinned Zen sources, applies the patches and copies the files in `overlay/`. It uses Zen's Surfer tool to prepare Firefox and Mozilla's build tools to compile and package the browser. The script prints the path to the executable. Generated files and the build cache live under `build/`.

To inspect the patched Zen sources without compiling Firefox, run `./build.sh --prepare`. This step only needs Git and Bash.

## Updating Zen

1. Choose a stable [Zen release](https://github.com/zen-browser/desktop/releases) and put its full commit ID in [zen.rev](zen.rev).
2. Run `./build.sh --prepare`. Review any conflicts in [patches](patches) and check the files in [overlay](overlay) against the new source tree. Make changes here, outside the generated checkout.
3. Build and launch alongside Zen. Check the profile path in `about:support`, then try a new tab, a pinned tab, a split and a restart.

## Credits and licensing

[Zen Browser](https://github.com/zen-browser/desktop) supplies the browser interface and build system. [Firefox](https://www.mozilla.org/firefox/) supplies the engine. Their authors retain their respective copyrights and notices.

Nostreka source files and the two SVG icons in `overlay/nostreka/` are available under the [Mozilla Public License 2.0](LICENSE). Third-party code and assets retain their respective terms. See [the trademark policy](TRADEMARK.md) for use of the name and logo.

When distributing an executable, tell recipients where to obtain the corresponding MPL-covered source, including the exact Firefox and Zen inputs and your modifications. Preserve required license and attribution notices.
