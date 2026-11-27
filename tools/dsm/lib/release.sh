#!/bin/bash
# Builds published by the Build workflow as releases `jellyfin-tizen-<Jellyfin Web tag>`
# with `build-info.env` and `jellyfin-tizen.tar.gz`.

RELEASE_PREFIX="jellyfin-tizen-"

# Prints `WEB_SHA:TIZEN_ID` of a build-info.env file (the identity of a build)
build_id() {
    local web_sha tizen_id
    web_sha="$(env_value WEB_SHA "$1")"
    tizen_id="$(env_value TIZEN_ID "$1")"
    [ -n "$web_sha" ] && [ -n "$tizen_id" ] && echo "$web_sha:$tizen_id"
}

# Prints the Jellyfin server version, e.g. 12.4.0
server_version() {
    curl -fsS --max-time 5 "${1%/}/System/Info/Public" 2>/dev/null | json_value Version
}

# Prints the tag of the latest Jellyfin Web release (via redirect, no API rate limits)
latest_web_tag() {
    curl -fsSI --max-time 10 https://github.com/jellyfin/jellyfin-web/releases/latest 2>/dev/null \
        | sed -n 's|^[Ll]ocation: .*/tag/\([^[:space:]]*\).*|\1|p' | head -1
}

# Jellyfin Web tags to try for a server version: v10.11.11 -> v10.11.11, 12.4.0 -> v12.4.0, v12.4
web_tags_for_version() {
    echo "v$1"
    [ "${1%.0}" = "$1" ] || echo "v${1%.0}"
}

# Find the first existing release for the given Jellyfin Web tags.
# Sets RELEASE and downloads its build-info.env to `dest`.
find_release() {
    local dest="$1" web_tag tag
    shift

    RELEASE=""

    for web_tag in "$@"; do
        tag="$RELEASE_PREFIX${web_tag//\//-}"

        if curl -fsSL --max-time 15 -o "$dest" "$RELEASES_URL/$tag/build-info.env" 2>/dev/null \
                && [ -n "$(build_id "$dest")" ]; then
            RELEASE="$tag"
            return 0
        fi
    done

    return 1
}

# Download and unpack the app files of RELEASE to `dir` (created)
download_package() {
    local dir="$1" archive="$1.tar.gz"

    mkdir -p "$dir" \
        && curl -fsSL --max-time 600 -o "$archive" "$RELEASES_URL/$RELEASE/jellyfin-tizen.tar.gz" 2>/dev/null \
        && tar -xzf "$archive" -C "$dir" \
        && rm -f "$archive" \
        && [ -f "$dir/config.xml" ] && [ -f "$dir/www/index.html" ]
}

# Application id from config.xml
app_id() {
    sed -n 's/.*<tizen:application[^>]* id="\([^"]*\)".*/\1/p' "$1/config.xml" | head -1
}
