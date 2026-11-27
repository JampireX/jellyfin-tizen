#!/bin/bash
#
# Stage the app files for Tizen packaging and write the build info.
# Run after `npm ci` / `npm run build` (www/ must exist).
#
# Usage: tools/package.sh <jellyfin-web source dir> <output dir>
#
# Output:
#   <output>/package/         The app files listed in tools/app-files.txt, with the app version
#                             <Jellyfin Web major>.<minor>.<build> in config.xml
#   <output>/build-info.env   WEB_REF, WEB_SHA, WEB_VERSION, TIZEN_ID, APP_ID, APP_VERSION, BUILT_AT
#
# Environment:
#   WEB_REF    Jellyfin Web branch or tag (label only)
#   TIZEN_ID   Jellyfin Tizen revision (default: git commit of this repository)
#   APP_BUILD  Build number, the third part of the app version (default: number of commits up to TIZEN_ID,
#              so it grows with every change of the app)

set -euo pipefail

die() {
    echo "ERROR: $*" >&2
    exit 1
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WEB_SRC="$(cd "${1:?Usage: $0 <jellyfin-web source dir> <output dir>}" && pwd)"
OUT="${2:?Usage: $0 <jellyfin-web source dir> <output dir>}"

[ -f "$ROOT/www/index.html" ] || die "$ROOT/www not found: build the app first (npm ci)"
[ -f "$WEB_SRC/package.json" ] || die "Not a Jellyfin Web source directory: $WEB_SRC"

WEB_SHA="$(git -C "$WEB_SRC" rev-parse HEAD 2>/dev/null || echo unknown)"
WEB_VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$WEB_SRC/package.json" | head -1)"
TIZEN_ID="${TIZEN_ID:-$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo local)}"
APP_ID="$(sed -n 's/.*<tizen:application[^>]* id="\([^"]*\)".*/\1/p' "$ROOT/config.xml" | head -1)"

rm -rf "$OUT/package"
mkdir -p "$OUT/package"
OUT="$(cd "$OUT" && pwd)"

# Only the listed files: anything else in the repository (e.g. jellyfin-tizen-certs/ of the certificate tool,
# with private keys) must not get into the package
APP_FILES="$ROOT/tools/app-files.txt"
[ -f "$APP_FILES" ] || die "$APP_FILES not found"

while IFS= read -r entry; do
    case "$entry" in
        /*|..|../*|*/..|*/../*|.) die "Invalid path in tools/app-files.txt: $entry" ;;
    esac

    [ -e "$ROOT/$entry" ] || die "$entry (listed in tools/app-files.txt) not found"

    mkdir -p "$OUT/package/$(dirname "$entry")"
    cp -a "$ROOT/$entry" "$OUT/package/$entry"
done < <(sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e '/^#/d' -e '/^$/d' "$APP_FILES")

# App version: <Jellyfin Web major>.<minor>.<build> (Tizen format: x.y.z, x/y <= 255, z <= 65535).
# Every build of the app gets its own version; the Jellyfin Web version is in build-info.env.
BUILD="${APP_BUILD:-$(git -C "$ROOT" rev-list --count "$TIZEN_ID" 2>/dev/null || true)}"
IFS=. read -r major minor patch extra <<< "$WEB_VERSION" || true
[[ "$BUILD" =~ ^[0-9]+$ ]] || BUILD="${patch:-}"
APP_VERSION="${major:-}.${minor:-}.$BUILD"

if [[ "${major:-}" =~ ^[0-9]+$ && "${minor:-}" =~ ^[0-9]+$ && "$BUILD" =~ ^[0-9]+$ && -z "${extra:-}" ]] \
        && [ "$major" -le 255 ] && [ "$minor" -le 255 ] && [ "$BUILD" -le 65535 ]; then
    sed -i -E "s/(<widget [^>]*version=\")[^\"]*\"/\1$APP_VERSION\"/" "$OUT/package/config.xml"
else
    APP_VERSION="$(sed -n -E 's/.*<widget [^>]*version="([^"]*)".*/\1/p' "$OUT/package/config.xml")"
fi

cat > "$OUT/build-info.env" <<INFO
WEB_REF=${WEB_REF:-unknown}
WEB_SHA=$WEB_SHA
WEB_VERSION=$WEB_VERSION
TIZEN_ID=$TIZEN_ID
APP_ID=$APP_ID
APP_VERSION=$APP_VERSION
BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
INFO

echo "Staged $(find "$OUT/package" -type f | wc -l) files ($(du -sh "$OUT/package" | cut -f1)): Jellyfin Web $WEB_VERSION (${WEB_REF:-unknown}), app version $APP_VERSION"
