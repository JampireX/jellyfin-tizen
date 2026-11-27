#!/bin/bash
#
# Keep Jellyfin for Tizen on Samsung TVs up to date with builds from GitHub Actions.
# Run it every minute from DSM Task Scheduler (user root). It doesn't build anything:
# the app is built by the Build workflow and published as releases `jellyfin-tizen-<Jellyfin Web tag>`.
#
# Every run (~1 s when there is nothing to do):
#   1. Finds the build matching the Jellyfin server version (--server), --web-ref or the latest
#      Jellyfin Web release, by its build-info.env (~300 bytes).
#   2. Picks the TVs that don't have this build yet and are ready: on, in Developer Mode with this NAS
#      as Host PC, Jellyfin not on the screen. Nothing else happens if there are none.
#   3. Downloads the build, signs and installs it to these TVs in a Tizen SDK container, then removes
#      the build and the container. The Tizen SDK image (~2 GB) is pulled once and kept.
#
# Usage:
#   jellyfin-tizen-updater.sh --tv <TV_IP> [--tv <TV_IP>...] [options]
#
# Options:
#   --tv IP                 TV to keep up to date (repeatable)
#   --server URL            Jellyfin server (e.g. http://127.0.0.1:8096): use the build matching its version
#   --web-ref TAG           Without --server: Jellyfin Web tag of the build (default: latest release)
#   --repo OWNER/NAME       GitHub repository with the builds (default: JampireX/jellyfin-tizen)
#   --certs DIR             author.p12, distributor.p12, passwords.env, optional device-profile.xml
#                           (without it, the sample Tizen certificate is used: Tizen 8+ TVs may refuse it)
#   --work DIR              Directory for logs/ and state/ (default: /volume1/docker/jellyfin-tizen)
#   --install-retry MIN     Retry a failed installation after MIN minutes (default: 30)
#   --install-when-visible  Install even if Jellyfin is on the TV screen (interrupts playback)
#   --reinstall             Uninstall first and install even if up to date (after a certificate change)
#   --remove-image          Remove the Tizen SDK Docker image after use (it's downloaded again next time)
#   --duid                  Only print the DUID of each --tv (for the Samsung certificate) and exit
#   --no-notify             Don't send DSM notifications (sent on a successful update and on the first
#                           failure of a build: notification center and Log Center)
#   --test-notify           Only send a test DSM notification and exit
#
# Force reinstall to a TV: delete <work>/state/tv-<IP>.installed (or run once with --reinstall).

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The Docker image of the updater copies them to a path the Docker daemon of the NAS can mount
CONTAINER_DIR="${JELLYFIN_TIZEN_CONTAINER_DIR:-$SCRIPT_DIR/container}"

for lib in common state release tv certs docker notify; do
    if [ ! -f "$SCRIPT_DIR/lib/$lib.sh" ] || [ ! -f "$SCRIPT_DIR/container/install.sh" ]; then
        echo "ERROR: $SCRIPT_DIR/lib/$lib.sh or container/ not found: copy the whole tools/dsm directory, e.g." >&2
        echo "  cd $SCRIPT_DIR && curl -fsSL https://github.com/JampireX/jellyfin-tizen/archive/refs/heads/master.tar.gz | tar -xz --strip-components=3 jellyfin-tizen-master/tools/dsm" >&2
        exit 1
    fi

    # shellcheck source=/dev/null
    . "$SCRIPT_DIR/lib/$lib.sh" || { echo "ERROR: Can't load $SCRIPT_DIR/lib/$lib.sh" >&2; exit 1; }
done

TVS=()
SERVER=""
WEB_REF=""
REPO="JampireX/jellyfin-tizen"
CERTS_DIR=""
WORK_DIR="/volume1/docker/jellyfin-tizen"
INSTALL_RETRY=30
INSTALL_WHEN_VISIBLE=0
REINSTALL=0
REMOVE_IMAGE=0
PRINT_DUID=0
NOTIFY=1
TEST_NOTIFY=0

usage() {
    sed -n '3,36p' "$0" | sed 's/^# \{0,1\}//'
    exit "${1:-0}"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --tv) TVS+=("${2:?}"); shift 2 ;;
        --server) SERVER="${2:?}"; shift 2 ;;
        --web-ref) WEB_REF="${2:?}"; shift 2 ;;
        --repo) REPO="${2:?}"; shift 2 ;;
        --certs) CERTS_DIR="${2:?}"; shift 2 ;;
        --work) WORK_DIR="${2:?}"; shift 2 ;;
        --install-retry) INSTALL_RETRY="${2:?}"; shift 2 ;;
        --install-when-visible) INSTALL_WHEN_VISIBLE=1; shift ;;
        --reinstall) REINSTALL=1; shift ;;
        --remove-image) REMOVE_IMAGE=1; shift ;;
        --keep-image) shift ;; # the default now
        --duid) PRINT_DUID=1; shift ;;
        --no-notify) NOTIFY=0; shift ;;
        --test-notify) TEST_NOTIFY=1; shift ;;
        -h|--help) usage 0 ;;
        *) echo "Unknown option: $1" >&2; usage 1 ;;
    esac
done

if [ "$TEST_NOTIFY" = 1 ]; then
    channels="$(notify_channels)"
    [ -n "$channels" ] || die "No DSM notification tools found (synodsmnotify, synologset1): is this a Synology NAS?"
    NOTIFY=1 notify info "Test notification: DSM notifications of the Jellyfin Tizen updater work"
    echo "Sent a test notification to:"
    echo "$channels" | sed 's/^/  - /'
    echo "Check the notification bell in DSM and Log Center -> Logs (it may take a few seconds)."
    exit 0
fi

[ ${#TVS[@]} -gt 0 ] || usage 1

for ip in "${TVS[@]}"; do
    is_ipv4 "$ip" || die "Invalid TV IP address: $ip"
done

[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "Invalid --repo (expected OWNER/NAME): $REPO"
is_number "$INSTALL_RETRY" || die "--install-retry must be a number of minutes"
[ -z "$CERTS_DIR" ] || CERTS_DIR="$(cd "$CERTS_DIR" 2>/dev/null && pwd)" || die "Certificate directory not found"
require_root

RELEASES_URL="${JELLYFIN_TIZEN_RELEASES_URL:-https://github.com/$REPO/releases/download}" # override for tests
STATE_DIR="$WORK_DIR/state"
LOG_DIR="$WORK_DIR/logs"
LOG="$LOG_DIR/updater.log"

mkdir -p "$STATE_DIR" "$LOG_DIR" || die "Can't create $WORK_DIR"

if ! lock_acquire; then
    say "Another run is in progress (PID $(cat "$STATE_DIR/updater.lock/pid" 2>/dev/null)), e.g. the scheduled task: try again in a minute"
    exit 0
fi

TMP="$(mktemp -d "$WORK_DIR/.tmp.XXXXXX")" || die "Can't create a temporary directory in $WORK_DIR"

cleanup() {
    docker_cleanup
    rm -rf "$TMP"
    lock_release
}

trap cleanup EXIT
trap 'exit 130' INT TERM HUP

rotate_log

# DUIDs for the certificate: `<IP> <DUID>` lines

if [ "$PRINT_DUID" = 1 ]; then
    docker_prepare || die "$DOCKER_ERROR"

    for ip in "${TVS[@]}"; do
        if duid="$(docker_duid "$ip")"; then
            echo "$ip $duid"
        else
            echo "ERROR: Can't read the DUID of $ip" >&2
            RC=1
        fi
    done

    exit "${RC:-0}"
fi

# 1. Find the build

WEB_TAGS=()

if [ -n "$SERVER" ]; then
    version="$(server_version "$SERVER")"

    if [ -z "$version" ]; then
        set_status server "Jellyfin server $SERVER is unreachable: update check skipped"
        exit 0
    fi

    set_status server "Jellyfin server $SERVER: version $version"
    mapfile -t WEB_TAGS < <(web_tags_for_version "$version")
elif [ -n "$WEB_REF" ]; then
    WEB_TAGS=("$WEB_REF")
else
    latest="$(latest_web_tag)"
    [ -n "$latest" ] || { set_status release "Can't get the latest Jellyfin Web release (GitHub unreachable?)"; exit 0; }
    WEB_TAGS=("$latest")
fi

INFO="$TMP/build-info.env"

if ! find_release "$INFO" "${WEB_TAGS[@]}"; then
    set_status release "No build '$RELEASE_PREFIX${WEB_TAGS[-1]}' in $REPO releases (or GitHub is unreachable). Run the Build workflow with web-ref ${WEB_TAGS[-1]}"
    exit 0
fi

BUILD_ID="$(build_id "$INFO")"
APP_VERSION="$(env_value APP_VERSION "$INFO")"
APP_ID="$(env_value APP_ID "$INFO")"
set_status release "Build: $RELEASE ($(env_value TIZEN_ID "$INFO" | cut -c1-7)), app version $APP_VERSION"

# 2. TVs to update

READY=()
NOT_READY=0

for ip in "${TVS[@]}"; do
    key="tv-$ip"

    if [ "$REINSTALL" != 1 ] && [ "$(installed_build "$ip")" = "$BUILD_ID" ]; then
        set_status "$key" "TV $ip: up to date (app version $APP_VERSION)"
        continue
    fi

    if [ "$REINSTALL" != 1 ] && recently_failed "$key" "$BUILD_ID" "$INSTALL_RETRY"; then
        say "TV $ip: the last installation of this build failed, next try within $INSTALL_RETRY min (or run with --reinstall)"
        continue
    fi

    if ! tv_ready "$ip" "$APP_ID"; then
        set_status "$key" "TV $ip: $TV_STATUS, update to $APP_VERSION is pending"
        NOT_READY=$((NOT_READY + 1))
        continue
    fi

    READY+=("$ip")
done

# --reinstall is a manual request to install now: a TV that isn't ready is an error
if [ "$REINSTALL" = 1 ] && [ "$NOT_READY" -gt 0 ]; then
    echo "Not installed to $NOT_READY TV(s): see the reason above or in $LOG" >&2
    [ ${#READY[@]} -gt 0 ] || exit 1
fi

[ ${#READY[@]} -gt 0 ] || exit 0

# 3. Download, sign and install

fail_all() {
    local ip
    for ip in "${READY[@]}"; do
        failed_before "tv-$ip" "$BUILD_ID" || notify err "Update of TV $ip to $APP_VERSION failed: $1"
        record_failure "tv-$ip" "$BUILD_ID"
        set_status "tv-$ip" "ERROR: TV $ip: $1 (retry in $INSTALL_RETRY min)"
    done
    echo "Jellyfin Tizen update failed: $1" >&2
    exit 1
}

load_certs || fail_all "$CERTS_ERROR"

log "Downloading $RELEASE"
download_package "$TMP/package" || fail_all "Download of $RELEASE failed"

docker_prepare || fail_all "$DOCKER_ERROR"

RC=0
[ "$REINSTALL" != 1 ] || [ "$NOT_READY" = 0 ] || RC=1

for ip in "${READY[@]}"; do
    key="tv-$ip"
    install_log="$LOG_DIR/install-$ip-$(date +%Y%m%d-%H%M%S).log"
    set_status "$key" "TV $ip: installing $APP_VERSION, see $install_log"

    if docker_install "$ip" "$TMP/package" "$TMP/out" > "$install_log" 2>&1; then
        set_installed_build "$ip" "$BUILD_ID"
        clear_failure "$key"
        set_status "$key" "TV $ip: installed app version $APP_VERSION"
        notify info "Jellyfin $APP_VERSION installed on TV $ip ($RELEASE, $(env_value TIZEN_ID "$INFO" | cut -c1-7))"
    else
        failed_before "$key" "$BUILD_ID" || notify err "Update of TV $ip to $APP_VERSION failed, see $install_log"
        record_failure "$key" "$BUILD_ID"
        set_status "$key" "ERROR: TV $ip: installation failed (retry in $INSTALL_RETRY min), see $install_log"
        echo "Jellyfin Tizen installation to $ip failed, see $install_log" >&2
        RC=1
    fi

    prune_logs "install-$ip" 10
done

exit "$RC"
