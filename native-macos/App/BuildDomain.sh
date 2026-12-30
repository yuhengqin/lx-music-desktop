#!/bin/sh
set -eu

cd "$PROJECT_DIR"
export CLANG_MODULE_CACHE_PATH="$PROJECT_DIR/.clang-module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$CLANG_MODULE_CACHE_PATH"
# 仅在不支持嵌套沙盒的构建环境中传入 SwiftPM 的 --disable-sandbox。
if [ "${SWIFTPM_SANDBOX_OPTION:-}" = "--disable-sandbox" ]; then
    set -- --disable-sandbox
fi
products="LXDomain LXLibrary LXNetwork LXSource LXInterface"
if [ "${TARGET_NAME:-}" = "LXSourceHost" ]; then
    products="LXDomain LXNetwork LXPlatformJS"
fi
for product in $products; do
    swift build --product "$product" --arch arm64 -c "${DOMAIN_PRODUCTS##*/}" \
        --scratch-path .build/xcode --cache-path .swiftpm-cache \
        --config-path .swiftpm-config --security-path .swiftpm-security \
        "$@"
done

# 只给应用打包固定歌单、脚本和合成信号。生成器其余格式留在构建缓存。
if [ "${TARGET_NAME:-}" = LXMusicNative ]; then
    export PATH="$PATH:/opt/homebrew/bin"
    key=$(shasum -a 256 Tests/Fixtures/manifest.json | cut -d ' ' -f 1)
    root="$PROJECT_DIR/.build/player-fixtures-$key"
    if [ ! -d "$root" ]; then
        staging=$(mktemp -d "$PROJECT_DIR/.build/player-fixtures.XXXXXXXX")
        trap 'rm -r "$staging"' EXIT
        trap 'exit 1' HUP INT TERM
        node Tests/Fixtures/generate_fixtures.mjs --seed 20261226 --full --out "$staging"
        node Scripts/player_fixtures.mjs "$staging"
        mv "$staging" "$root"
        trap - EXIT HUP INT TERM
    fi
    dest="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/Fixtures"
    dest_parent=$(dirname "$dest")
    mkdir -p "$dest_parent"
    dest_stage=$(mktemp -d "$dest_parent/.fixtures-stage.XXXXXXXX")
    trap 'rm -rf "$dest_stage"' EXIT
    trap 'exit 1' HUP INT TERM
    node Scripts/player_fixtures.mjs "$root" "$dest_stage"
    if [ -e "$dest" ]; then
        dest_old=$(mktemp -d "$dest_parent/.fixtures-old.XXXXXXXX")
        rmdir "$dest_old"
        mv "$dest" "$dest_old"
        if mv "$dest_stage" "$dest"; then
            rm -rf "$dest_old"
        else
            mv "$dest_old" "$dest"
            exit 1
        fi
    else
        mv "$dest_stage" "$dest"
    fi
    trap - EXIT HUP INT TERM
fi
