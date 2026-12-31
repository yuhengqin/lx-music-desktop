#!/bin/sh
set -eu
native=$(cd "$(dirname "$0")/.." && pwd)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
original="$native/.derived-data/Build/Products/Release/LXMusicNative.app"
service=Contents/XPCServices/LXSourceHost.xpc
binary=Contents/MacOS/LXSourceHost
main=Contents/MacOS/LXMusicNative

sandbox_only() {
    codesign -d --xml --entitlements - "$1" > "$root/signed.plist" &&
        test -s "$root/signed.plist" &&
        test "$(plutil -convert json -o - "$root/signed.plist")" = '{"com.apple.security.app-sandbox":true}'
}

echo '一、原始构建产物签名检查'
xpc="$original/$service"
test "$(lipo -archs "$original/$main")" = arm64
test "$(lipo -archs "$xpc/$binary")" = arm64
test "$(plutil -extract CFBundleIdentifier raw "$xpc/Contents/Info.plist")" = com.lxmusic.native.validation.source-host
otool -L "$original/$main" > "$root/main-deps"
if grep -q JavaScriptCore "$root/main-deps"; then
    echo 'Release 主程序意外链接 JavaScriptCore' >&2
    exit 1
fi
# 单看主程序会漏掉被静态链接器裁剪的依赖。逐个检查交给主程序的完整归档。
for product in LXSource LXInterface; do
    archive="$native/.build/xcode/release/lib$product.a"
    ar -t "$archive" > "$root/$product-symbols"
    nm -u "$archive" >> "$root/$product-symbols"
    if grep -Eq 'LXPlatformJS|SourceHostEngine|JavaScriptCore|_JSContext|_JSValue|_JSObject' "$root/$product-symbols"; then
        echo "$product 静态库包含脚本引擎或直接引用 JavaScriptCore" >&2
        exit 1
    fi
done
echo 'LXSource 和 LXInterface 静态库均无脚本引擎依赖'
otool -L "$xpc/$binary" > "$root/service-deps"
grep JavaScriptCore "$root/service-deps"
echo 'arm64 与嵌入位置通过，Release 主程序未直接链接 JavaScriptCore'
codesign -dv "$xpc" 2>&1 || true
if sandbox_only "$xpc" && codesign --verify --strict --deep "$original"; then
    echo '原始应用签名通过，XPC 仅有 App Sandbox 权限'
else
    echo '原始产物未通过沙盒签名检查，不可作为已启用沙盒的交付产物'
    if test ! -s "$root/signed.plist"; then
        "$xpc/$binary" --check-sandbox-refusal
    fi
fi

# 保留有效的本地代码签名以便 arm64 执行，故意不带任何沙盒权限。
ditto "$xpc" "$root/negative.xpc"
codesign --force -s - "$root/negative.xpc"
codesign --verify --strict "$root/negative.xpc"
codesign -d --xml --entitlements - "$root/negative.xpc" > "$root/negative.plist"
test ! -s "$root/negative.plist"
APP_SANDBOX_CONTAINER_ID=com.lxmusic.native.validation.source-host \
    "$root/negative.xpc/$binary" --check-sandbox-refusal

echo '二、临时 ad-hoc 沙盒重签副本验收'
app="$root/LXMusicNative.app"
ditto "$original" "$app"
xpc="$app/$service"
codesign --force -s - --entitlements "$native/SourceHost/LXSourceHost.entitlements" "$xpc"
codesign --force -s - "$app"
codesign --verify --strict --deep --verbose=2 "$app"
sandbox_only "$xpc"
plutil -p "$root/signed.plist"
echo '临时副本签名通过，开始真实 XPC 验收'
LX_SOURCE_PROBE=synthetic "$app/$main" --source-host-check
