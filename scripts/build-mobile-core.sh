#!/bin/sh
# Builds the on-device document store (mobile/native/qtaskcore) for iOS and
# drops it where the qtask-native Expo module links it:
#
#   mobile/modules/qtask-native/ios/Qtaskcore.xcframework
#
# Not checked in. Run this before `expo prebuild`, `expo run:ios` or an EAS
# build: mobile/native/go.mod replaces kdb with the sibling ../kdb checkout, so
# an EAS worker cannot compile the Go itself and uploads this prebuilt instead.
#
# Needs gomobile (go install golang.org/x/mobile/cmd/gomobile@latest &&
# gomobile init) and Xcode.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
OUT="$ROOT/mobile/modules/qtask-native/ios"

# gomobile installs to $GOPATH/bin, which is often not on PATH.
PATH="$PATH:$(go env GOPATH 2>/dev/null || echo "$HOME/go")/bin"
export PATH
command -v go >/dev/null || { echo "go not found" >&2; exit 1; }
command -v gomobile >/dev/null || { echo "gomobile not found: go install golang.org/x/mobile/cmd/gomobile@latest && gomobile init" >&2; exit 1; }
[ -f "$ROOT/../kdb/go/go.mod" ] || { echo "the kdb sibling checkout is missing at $ROOT/../kdb" >&2; exit 1; }

mkdir -p "$OUT"
rm -rf "$OUT/Qtaskcore.xcframework"
cd "$ROOT/mobile/native"
gomobile bind -target=ios,iossimulator -trimpath -ldflags="-s -w" \
  -o "$OUT/Qtaskcore.xcframework" ./qtaskcore
echo "ios: $(du -sh "$OUT/Qtaskcore.xcframework" | cut -f1) total, $(du -sh "$OUT/Qtaskcore.xcframework/ios-arm64" | cut -f1) arm64"
