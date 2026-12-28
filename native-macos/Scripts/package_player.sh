#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
products="$PWD/.derived-data/Build/Products/Release"
original="$products/LXMusicNative.app"
app="$products/LXMusic.app"
test ! -L "$app"
codesign --verify --deep --strict "$original"
work=$(mktemp -d "$products/.player.XXXXXXXX")
trap 'rm -r "$work"' EXIT
trap 'exit 1' HUP INT TERM
staged="$work/LXMusic.app"
ditto "$original" "$staged"
info="$staged/Contents/Info.plist"
exe="$staged/Contents/MacOS/LXMusicNative"
host="$staged/Contents/XPCServices/LXSourceHost.xpc"
service="$host/Contents/MacOS/LXSourceHost"
codesign --verify --strict "$host"
test -x "$exe"
test -x "$service"
cmp "$original/Contents/MacOS/LXMusicNative" "$exe"
test "$(plutil -extract CFBundleIdentifier raw "$info")" = com.lxmusic.native.validation
test "$(plutil -extract CFBundleIdentifier raw "$host/Contents/Info.plist")" = com.lxmusic.native.validation.source-host
test "$(lipo -archs "$exe")" = arm64
test "$(lipo -archs "$service")" = arm64
links=$(otool -L "$exe")
if printf '%s\n' "$links" | grep -q JavaScriptCore; then
    echo "主程序直接链接了 JavaScriptCore" >&2
    exit 1
fi
node Scripts/player_fixtures.mjs "$staged/Contents/Resources/Fixtures"

# 仅验证包允许固定样本域名的明文 HTTP。若原包已另配 ATS 则拒绝覆盖。
plutil -insert NSAppTransportSecurity -json '{"NSExceptionDomains":{"media.example.invalid":{"NSExceptionAllowsInsecureHTTPLoads":true}}}' "$info"
rights="$work/host.plist"
printf '%s\n' '{"com.apple.security.app-sandbox":true}' | plutil -convert xml1 -o "$rights" -
codesign --force --sign - --entitlements "$rights" "$host"
codesign --force --sign - "$staged"
codesign --verify --strict "$host"
codesign --verify --deep --strict "$staged"
codesign -d --entitlements - --xml "$host" > "$work/actual.plist"

# 同卷原子交换非空目录。失败时原产品不变，成功后旧副本随临时目录清理。
/usr/bin/python3 - "$work/actual.plist" "$staged" "$app" <<'PY'
import ctypes, os, plistlib, sys
rights, staged, target = sys.argv[1:]
with open(os.path.join(staged, 'Contents', 'Info.plist'), 'rb') as f:
    ats = plistlib.load(f).get('NSAppTransportSecurity')
expected = {'NSExceptionDomains': {'media.example.invalid': {'NSExceptionAllowsInsecureHTTPLoads': True}}}
if ats != expected:
    sys.exit('ATS 必须仅包含受控样本域名例外')
with open(rights, 'rb') as f:
    entitlements = plistlib.load(f)
if len(entitlements) != 1 or entitlements.get('com.apple.security.app-sandbox') is not True:
    sys.exit('XPC 权限不符合白名单')
if os.path.islink(target):
    sys.exit('目标不能是符号链接')
if os.path.exists(target):
    if not os.path.isdir(target):
        sys.exit('目标不是应用目录')
    libc = ctypes.CDLL(None, use_errno=True)
    RENAME_SWAP = 0x00000002
    if libc.renamex_np(os.fsencode(staged), os.fsencode(target), RENAME_SWAP):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
else:
    os.rename(staged, target)
PY
printf '%s\n' "$app"
