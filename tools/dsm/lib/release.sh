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

SERVER_TIMEOUT="${JELLYFIN_TIZEN_SERVER_TIMEOUT:-10}" # seconds per try (the override is for tests only)

# Prints the Jellyfin server version, e.g. 12.4.0. Two tries: at night the server may answer slowly (scheduled
# tasks, a database optimization) or restart.
server_version() {
    local version try

    for try in 1 2; do
        version="$(curl -fsS --max-time "$SERVER_TIMEOUT" "${1%/}/System/Info/Public" 2>/dev/null | json_value Version)"
        [ -z "$version" ] || { echo "$version"; return 0; }
        [ "$try" = 2 ] || sleep 2
    done

    return 1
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

# The latest stable release `v<app version>` of the Release workflow (`releases/latest`: no API, no rate limit).
# Sets RELEASE to its tag (RELEASE_TAG of its build-info.env) and downloads its build-info.env to `dest`.
find_stable_release() {
    local dest="$1" tag

    RELEASE=""
    curl -fsSL --max-time 15 -o "$dest" "$LATEST_URL/build-info.env" 2>/dev/null && [ -n "$(build_id "$dest")" ] || return 1

    tag="$(env_value RELEASE_TAG "$dest")"
    [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
    RELEASE="$tag"
}

# major.minor of a version: 12.4.0 -> 12.4
series_of() {
    local major minor
    IFS=. read -r major minor _ <<< "${1#v}"
    echo "$major.$minor"
}

# SHA-256 of a file (empty if there is no tool for it)
sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d' ' -f1
    elif command -v openssl >/dev/null 2>&1; then
        openssl dgst -sha256 "$1" | sed 's/.*= *//'
    fi
}

# Download and unpack the app files of RELEASE to `dir` (created), checked against PACKAGE_SHA256 of the
# build-info.env `info` (builds published before it was added have none).
# Returns 2 if the release is being replaced by a new build: the Build workflow uploads the new tarball, then the new
# build-info.env, so between the two downloads the tarball may be missing (404) or of the next build.
download_package() {
    local dir="$1" info="$2" archive="$1.tar.gz" code rc=0 expected actual

    mkdir -p "$dir" || return 1

    # With run_limited (not in a $(...) subshell) a stop doesn't wait for the download
    run_limited 660 curl -fsSL --max-time 600 -o "$archive" -w '%{http_code}' \
        "$RELEASES_URL/$RELEASE/jellyfin-tizen.tar.gz" > "$archive.code" 2>/dev/null || rc=$?
    code="$(cat "$archive.code" 2>/dev/null)"
    rm -f "$archive.code"

    if [ "$rc" != 0 ]; then
        [ "$code" != 404 ] || return 2
        return 1
    fi

    expected="$(env_value PACKAGE_SHA256 "$info")"

    if [ -n "$expected" ]; then
        actual="$(sha256_of "$archive")"
        # Can't check without sha256sum or openssl: the unpacked files are still checked below
        [ -z "$actual" ] || [ "$actual" = "$expected" ] || return 2
    fi

    tar -xzf "$archive" -C "$dir" \
        && rm -f "$archive" \
        && [ -f "$dir/config.xml" ] && [ -f "$dir/www/index.html" ]
}

# Application id from config.xml
app_id() {
    sed -n 's/.*<tizen:application[^>]* id="\([^"]*\)".*/\1/p' "$1/config.xml" | head -1
}
