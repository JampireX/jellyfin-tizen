#!/bin/bash
#
# Stage the app files for Tizen packaging and write the build info.
# Run after `npm ci` / `npm run build` (www/ must exist).
#
# Usage: tools/package.sh <jellyfin-web source dir> <output dir>
#
# Output:
#   <output>/package/         App files (same exclusions as `tizen build-web` in README),
#                             app version in config.xml follows Jellyfin Web
#   <output>/build-info.env   WEB_REF, WEB_SHA, WEB_VERSION, TIZEN_ID, APP_ID, APP_VERSION, BUILT_AT
#
# Environment:
#   WEB_REF    Jellyfin Web branch or tag (label only)
#   TIZEN_ID   Jellyfin Tizen revision (default: git commit of this repository)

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

shopt -s nullglob

for file in "$ROOT"/*; do
    case "$(basename "$file")" in
        node_modules|gulpfile*|README*|package.json|package-lock.json|yarn.lock|test|tools) continue ;;
    esac

    # Don't copy the output into itself
    [ "$file" != "$OUT" ] || continue

    cp -a "$file" "$OUT/package/"
done

# App version follows Jellyfin Web (Tizen format: x.y.z, x/y <= 255, z <= 65535)
APP_VERSION="$WEB_VERSION"
IFS=. read -r major minor patch extra <<< "$APP_VERSION" || true

if [[ "${major:-}" =~ ^[0-9]+$ && "${minor:-}" =~ ^[0-9]+$ && "${patch:-}" =~ ^[0-9]+$ && -z "${extra:-}" ]] \
        && [ "$major" -le 255 ] && [ "$minor" -le 255 ] && [ "$patch" -le 65535 ]; then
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
