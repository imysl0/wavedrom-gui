FROM node:20-bookworm

ENV DEBIAN_FRONTEND=noninteractive
ENV RUSTUP_HOME=/usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo
ENV XWIN_CACHE_DIR=/usr/local/cargo-xwin
ENV XWIN_ARCH=x86_64
ENV PATH=/usr/local/cargo/bin:$PATH

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential ca-certificates clang curl llvm lld nsis pkg-config zip unzip \
    && rm -rf /var/lib/apt/lists/*

ARG NSIS_URL=https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip
RUN set -eu; \
    if ! curl --proto '=https' --tlsv1.2 -fsSL --retry 3 "$NSIS_URL" -o /tmp/nsis-3.13.zip; then \
        echo "官方地址下载失败，改用 gh-proxy.com 镜像"; \
        curl --proto '=https' --tlsv1.2 -fsSL --retry 3 "https://gh-proxy.com/$NSIS_URL" -o /tmp/nsis-3.13.zip; \
    fi; \
    echo "ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8  /tmp/nsis-3.13.zip" | sha256sum -c -; \
    unzip -p /tmp/nsis-3.13.zip nsis-3.13/Include/Win/RestartManager.nsh \
        > /usr/share/nsis/Include/Win/RestartManager.nsh; \
    test -s /usr/share/nsis/Include/Win/RestartManager.nsh; \
    rm /tmp/nsis-3.13.zip

RUN curl --proto '=https' --tlsv1.2 -fsSL --retry 3 https://sh.rustup.rs -o /tmp/rustup-init.sh \
    && sh /tmp/rustup-init.sh -y --profile minimal --default-toolchain 1.96.0 --no-modify-path \
    && rustup target add x86_64-pc-windows-msvc \
    && cargo install --locked --version 0.24.2 cargo-xwin \
    && rm /tmp/rustup-init.sh

RUN cargo xwin cache xwin

# Login shells reset PATH, so expose the toolchain through /usr/local/bin as well.
RUN for tool in /usr/local/cargo/bin/*; do \
        ln -s "$tool" "/usr/local/bin/$(basename "$tool")"; \
    done

ARG NSIS_TAURI_UTILS_URL=https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.6.1/nsis_tauri_utils.zip
RUN set -eu; \
    if ! curl --proto '=https' --tlsv1.2 -fsSL --retry 3 "$NSIS_TAURI_UTILS_URL" -o /tmp/nsis_tauri_utils.zip; then \
        echo "官方地址下载失败，改用 gh-proxy.com 镜像"; \
        curl --proto '=https' --tlsv1.2 -fsSL --retry 3 "https://gh-proxy.com/$NSIS_TAURI_UTILS_URL" -o /tmp/nsis_tauri_utils.zip; \
    fi; \
    echo "83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96  /tmp/nsis_tauri_utils.zip" | sha256sum -c -; \
    plugin_dir=/root/.cache/tauri/NSIS-plugins/nsis_tauri_utils-0.6.1; \
    mkdir -p "$plugin_dir"; \
    unzip -q /tmp/nsis_tauri_utils.zip -d "$plugin_dir"; \
    rm /tmp/nsis_tauri_utils.zip

WORKDIR /workspace
