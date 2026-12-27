#!/bin/sh
set -eu

cd "$PROJECT_DIR"
export CLANG_MODULE_CACHE_PATH="$PROJECT_DIR/.clang-module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$CLANG_MODULE_CACHE_PATH"
# 仅在不支持嵌套沙盒的构建环境中传入 SwiftPM 的 --disable-sandbox。
if [ "${SWIFTPM_SANDBOX_OPTION:-}" = "--disable-sandbox" ]; then
    set -- --disable-sandbox
fi
products="LXDomain LXSource LXInterface"
if [ "${TARGET_NAME:-}" = "LXSourceHost" ]; then
    products=LXNetwork
fi
for product in $products; do
    swift build --product "$product" --arch arm64 -c "${DOMAIN_PRODUCTS##*/}" \
        --scratch-path .build/xcode --cache-path .swiftpm-cache \
        --config-path .swiftpm-config --security-path .swiftpm-security \
        "$@"
done
