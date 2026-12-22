# SPDX-License-Identifier: MPL-2.0
FROM node:22-bookworm@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    python3 python3-pip python3-dev python3-venv python3-setuptools dos2unix yasm nasm \
    build-essential libgtk2.0-dev m4 uuid libasound2-dev libcurl4-openssl-dev libdbus-1-dev \
    libdrm-dev libdbus-glib-1-dev libgtk-3-dev libpulse-dev libx11-xcb-dev libxt-dev xvfb \
    xauth lld llvm clang pkg-config libx11-dev libnotify-dev libxss1 libnss3 libgbm-dev \
    libvpx-dev libpci-dev libavcodec59 ccache unzip zip zstd rsync gettext locales ca-certificates dbus-x11 \
    && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 --chmod=755 \
    https://static.rust-lang.org/rustup/archive/1.29.3/x86_64-unknown-linux-gnu/rustup-init /usr/local/bin/rustup-init
ENV PATH=/home/dev/.cargo/bin:$PATH HOME=/home/dev LANG=C.UTF-8
WORKDIR /src
