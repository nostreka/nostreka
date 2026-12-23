# Nostreka on Arch Linux x86_64

The [signed pacman repository](https://github.com/nostreka/nostreka/releases/tag/arch-x86_64) distributes the browser and its conversation client as `nostreka-bin`. Pacman owns the installation under `/opt/nostreka` and handles updates. Run the browser as your regular user. [Nostreka AI](../HOST.md) is a separate installation.

The `nostreka-bin 0.1a36-1` package uses the [browser source archive](https://github.com/nostreka/nostreka/releases/download/v0.1.0-alpha.36/nostreka-3c67a227244195f174be041ac9fa43f17d0b43f1-source.tar) and the [Arch packaging files](https://github.com/nostreka/nostreka/tree/v0.1.0-alpha.36/arch). For previous versions, see the [0.1a6 release](https://github.com/nostreka/nostreka/releases/tag/v0.1.0-alpha.6) and [earlier browser sources](../BUILDING.md#earlier-browser-sources).

## Keep your existing profile

If you're switching from the Linux archive, open `about:support` and note the **Profile Directory** before you quit Nostreka. Back up that directory with the browser closed. Changing the installation path can make Gecko select a new profile.

## Add the repository

Download the public key and inspect its fingerprint.

```sh
curl -fL https://github.com/nostreka/nostreka/releases/download/arch-x86_64/nostreka-arch.asc -o nostreka-arch.asc
gpg --show-keys --with-fingerprint nostreka-arch.asc
```

Continue only if there is exactly one key and its full fingerprint matches
`449F 455F F475 AF1B C3D3  DFBA BA4F D815 0B9A D3FF`.

```sh
sudo pacman-key --add nostreka-arch.asc
sudo pacman-key --lsign-key 449F455FF475AF1BC3D3DFBABA4FD8150B9AD3FF
```

Append this section to `/etc/pacman.conf`. Keep signature checks enabled for both packages and databases.

```ini
[nostreka]
SigLevel = Required TrustedOnly
Server = https://github.com/nostreka/nostreka/releases/download/arch-x86_64
```

```sh
sudo pacman -Syu nostreka-bin
```

## Launch and update

For a fresh installation, launch Nostreka from the application menu. To reuse a profile, first run `/usr/bin/nostreka -P` as your regular user. Select your existing profile and make it the default. Check **Profile Directory** in `about:support` against the path you recorded. Update any personal launchers or URL handlers that still point to the old installation. Confirm a normal launch uses the same profile before removing the old copy.

Future versions arrive with `sudo pacman -Syu`. Restart Nostreka after an upgrade. Check the installed version with `pacman -Q nostreka-bin` and the running version in `about:support`. The package disables the built-in browser updater.
