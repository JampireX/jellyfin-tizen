#!/bin/bash
#
# Keep Jellyfin for Tizen on Samsung TVs up to date with builds from GitHub Actions.
# Run it every minute from DSM Task Scheduler (user root). It doesn't build anything:
# the app is built by the Build workflow and published as releases `jellyfin-tizen-<Jellyfin Web tag>`.
#
# Every run (~1 s when there is nothing to do):
#   1. Finds the build matching the Jellyfin server version (--server), --web-ref or the latest
#      Jellyfin Web release, by its build-info.env (~300 bytes). With --channel release: the latest stable
#      release `v<app version>` instead, if it's for the Jellyfin version of the server.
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
#   --channel build|release build: every build of the app (default); release: only stable releases
#   --wake HOURS            Wake a TV that is off for an update within these hours (e.g. 3-5: 03:00-04:59) with
#                           Wake-on-LAN, then turn it off again (needs --pair-tv once and the Docker image)
#   --tv-mac IP=MAC         MAC address of a TV for Wake-on-LAN (default: learnt while the TV is on; repeatable)
#   --pair-tv               Only pair with each --tv (allow it on the TV screen): needed to turn a woken TV off
#   --wake-test             Only turn each --tv off and wake it up again (then off), to test --wake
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

for lib in common state release tv certs docker notify wake; do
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
CHANNEL=build
WAKE_HOURS=""
PAIR_TV=0
WAKE_TEST=0

usage() {
    sed -n '3,42p' "$0" | sed 's/^# \{0,1\}//'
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
        --channel) CHANNEL="${2:?}"; shift 2 ;;
        --wake) WAKE_HOURS="${2:?}"; shift 2 ;;
        --tv-mac) TV_MACS+=("${2:?}"); shift 2 ;;
        --pair-tv) PAIR_TV=1; shift ;;
        --wake-test) WAKE_TEST=1; shift ;;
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
[[ "$CHANNEL" =~ ^(build|release)$ ]] || die "Invalid --channel (build or release): $CHANNEL"
[ -z "$WAKE_HOURS" ] || valid_wake_hours "$WAKE_HOURS" || die "Invalid --wake (hours like 3-5): $WAKE_HOURS"

for i in "${!TV_MACS[@]}"; do
    mac="$(normalize_mac "${TV_MACS[$i]#*=}")" && is_ipv4 "${TV_MACS[$i]%%=*}" || die "Invalid --tv-mac (IP=MAC): ${TV_MACS[$i]}"
    TV_MACS[i]="${TV_MACS[$i]%%=*}=$mac"
done
is_number "$INSTALL_RETRY" || die "--install-retry must be a number of minutes"
INSTALL_RETRY=$((10#$INSTALL_RETRY)) # `08` is not octal
[ -z "$CERTS_DIR" ] || CERTS_DIR="$(cd "$CERTS_DIR" 2>/dev/null && pwd)" || die "Certificate directory not found"
require_root

RELEASES_URL="${JELLYFIN_TIZEN_RELEASES_URL:-https://github.com/$REPO/releases/download}" # override for tests
LATEST_URL="${JELLYFIN_TIZEN_LATEST_URL:-https://github.com/$REPO/releases/latest/download}" # override for tests
STATE_DIR="$WORK_DIR/state"
LOG_DIR="$WORK_DIR/logs"
LOG="$LOG_DIR/updater.log"

mkdir -p "$STATE_DIR" "$LOG_DIR" || die "Can't create $WORK_DIR"

if ! lock_acquire; then
    say "Another run is in progress${LOCK_HOLDER:+ (PID $LOCK_HOLDER)}, e.g. the scheduled task: try again in a minute"
    exit 0
fi

TMP=""

# On exit, also on TERM (docker stop) and INT: stop the running docker/curl command, remove the SDK container of a running installation,
# the temporary files and the lock
cleanup() {
    # A second signal must not cut the cleanup short
    trap '' INT TERM HUP
    stop_limited
    docker_cleanup
    wait_stopped
    # TVs woken for the update are turned off again, whatever happened
    power_off_woken
    [ -z "$TMP" ] || rm -rf "$TMP"
    lock_release
}

trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# Temporary directories of runs that were killed (with the lock, no other run uses them)
rm -rf "$WORK_DIR"/.tmp.*

TMP="$(mktemp -d "$WORK_DIR/.tmp.XXXXXX")" || die "Can't create a temporary directory in $WORK_DIR"

rotate_log

# DUIDs for the certificate: `<IP> <DUID>` lines

if [ "$PRINT_DUID" = 1 ]; then
    docker_prepare || die "$DOCKER_ERROR"

    for ip in "${TVS[@]}"; do
        # To a file, not $(...): in a subshell a stop would wait for the container
        if docker_duid "$ip" > "$TMP/duid"; then
            echo "$ip $(cat "$TMP/duid")"
        else
            echo "ERROR: Can't read the DUID of $ip" >&2
            RC=1
        fi
    done

    exit "${RC:-0}"
fi

# Pairing with the remote control API of the TVs (to turn them off after a Wake-on-LAN update)

if [ "$PAIR_TV" = 1 ]; then
    for ip in "${TVS[@]}"; do
        echo "TV $ip: allow \"$REMOTE_NAME\" on the TV screen (waiting up to 60 s)..."
        pair_tv "$ip" || RC=1
    done
    exit "${RC:-0}"
fi

if [ "$WAKE_TEST" = 1 ]; then
    BUILD_ID="wake-test"
    for ip in "${TVS[@]}"; do
        blocker="$(wake_blocker "$ip")"
        [ -z "$blocker" ] || { echo "TV $ip can't be woken: $blocker" >&2; RC=1; continue; }

        if ! tv_is_off "$ip"; then
            echo "TV $ip: turning it off"
            power_off "$ip" || { echo "TV $ip: couldn't turn it off: run --pair-tv again" >&2; RC=1; continue; }
            sleep "$WAKE_SETTLE"
        fi

        echo "TV $ip: waking it up (up to $WAKE_WAIT s)"
        if wake_tv "$ip" ""; then
            echo "TV $ip: woken up, ready for installations; turning it off again"
        else
            echo "TV $ip didn't come up: is Power On with Mobile on (Settings -> General -> Network -> Expert Settings)? Status: $TV_STATUS" >&2
            RC=1
        fi
        power_off_woken
    done
    exit "${RC:-0}"
fi

# 1. Find the build

WEB_TAGS=()

if [ -n "$SERVER" ]; then
    if version="$(server_version "$SERVER")"; then
        set_status server "Jellyfin server $SERVER: version $version"
        echo "$version" > "$STATE_DIR/server-version"
    else
        # The app doesn't need the server to be installed: the last known version is enough (e.g. a server busy or
        # restarting at night, within the hours of --wake)
        version="$(cat "$STATE_DIR/server-version" 2>/dev/null)"

        if ! [[ "$version" =~ ^[0-9]+\.[0-9]+ ]]; then
            set_status server "Jellyfin server $SERVER is unreachable: update check skipped"
            exit 0
        fi

        set_status server "Jellyfin server $SERVER is unreachable: using its last known version $version"
    fi

    mapfile -t WEB_TAGS < <(web_tags_for_version "$version")
elif [ -n "$WEB_REF" ]; then
    WEB_TAGS=("$WEB_REF")
else
    latest="$(latest_web_tag)"
    [ -n "$latest" ] || { set_status release "Can't get the latest Jellyfin Web release (GitHub unreachable?)"; exit 0; }
    WEB_TAGS=("$latest")
fi

INFO="$TMP/build-info.env"

if [ "$CHANNEL" = release ]; then
    if ! find_stable_release "$INFO"; then
        set_status release "No stable release in $REPO (or GitHub is unreachable): run the Release workflow, or use --channel build"
        exit 0
    fi

    # The release must be for the Jellyfin version of the server (its major.minor)
    if [ -n "$SERVER" ] && [ "$(series_of "$(env_value WEB_VERSION "$INFO")")" != "$(series_of "$version")" ]; then
        set_status release "The latest release $RELEASE is for Jellyfin $(env_value WEB_VERSION "$INFO"), the server has $version: waiting for a release for it (or use --channel build)"
        exit 0
    fi
elif ! find_release "$INFO" "${WEB_TAGS[@]}"; then
    # The first tag is the exact server version (v10.11.0; there's no Jellyfin Web tag v10.11)
    set_status release "No build '$RELEASE_PREFIX${WEB_TAGS[0]}' in $REPO releases (or GitHub is unreachable). Run the Build workflow with web-ref ${WEB_TAGS[0]}"
    exit 0
fi

BUILD_ID="$(build_id "$INFO")"
APP_VERSION="$(env_value APP_VERSION "$INFO")"
APP_ID="$(env_value APP_ID "$INFO")"
set_status release "Build: $RELEASE ($(env_value TIZEN_ID "$INFO" | cut -c1-7)), app version $APP_VERSION"

# 2. TVs to update

READY=()
NOT_READY=0
WAKE=()

for ip in "${TVS[@]}"; do
    key="tv-$ip"

    if [ "$REINSTALL" != 1 ] && [ "$(installed_build "$ip")" = "$BUILD_ID" ]; then
        set_status "$key" "TV $ip: up to date (app version $APP_VERSION)"
        # The MAC address for Wake-on-LAN, if the TV talked to the NAS lately (ARP table)
        [ -z "$WAKE_HOURS" ] || [ -n "$(tv_mac "$ip")" ] || learn_mac "$ip"
        continue
    fi

    if [ "$REINSTALL" != 1 ] && recently_failed "$key" "$BUILD_ID" "$INSTALL_RETRY"; then
        say "TV $ip: the last installation of this build failed, next try within $INSTALL_RETRY min (or run with --reinstall)"
        continue
    fi

    if ! tv_ready "$ip" "$APP_ID"; then
        status="TV $ip: $TV_STATUS, update to $APP_VERSION is pending"

        # Off (or in standby): woken within the hours of --wake, once per build and night
        if [ -n "$WAKE_HOURS" ] && [[ "$TV_STATUS" =~ ^(off|in\ standby) ]]; then
            blocker="$(wake_blocker "$ip")"

            if [ -n "$blocker" ]; then
                status+=" (can't be woken: $blocker)"
            elif ! in_wake_window "$WAKE_HOURS"; then
                status+=" (Wake-on-LAN at $WAKE_HOURS h)"
            elif woken_tonight "$ip"; then
                status+=" (already woken for it tonight)"
            else
                WAKE+=("$ip")
                continue
            fi
        else
            # The MAC address for Wake-on-LAN, while the TV answers
            [[ "$TV_STATUS" =~ ^off ]] || learn_mac "$ip"
        fi

        set_status "$key" "$status"
        NOT_READY=$((NOT_READY + 1))
        continue
    fi

    learn_mac "$ip"
    READY+=("$ip")
done

for ip in "${WAKE[@]}"; do
    if wake_tv "$ip" "$APP_ID"; then
        READY+=("$ip")
    else
        set_status "tv-$ip" "TV $ip: didn't come up after Wake-on-LAN ($TV_STATUS), update to $APP_VERSION is pending. Is Power On with Mobile on?"
        NOT_READY=$((NOT_READY + 1))
    fi
done

# --reinstall is a manual request to install now: a TV that isn't ready is an error
if [ "$REINSTALL" = 1 ] && [ "$NOT_READY" -gt 0 ]; then
    echo "Not installed to $NOT_READY TV(s): see the reason above or in $LOG" >&2
    [ ${#READY[@]} -gt 0 ] || exit 1
fi

[ ${#READY[@]} -gt 0 ] || exit 0

# 3. Download, sign and install

# Notify of a failure once per build; a manual --reinstall every time (it's usually run after a failure)
notify_failure() {
    if [ "$REINSTALL" = 1 ] || ! failed_before "tv-$1" "$BUILD_ID"; then
        notify err "$2"
    fi
}

fail_all() {
    local ip
    for ip in "${READY[@]}"; do
        notify_failure "$ip" "Update of TV $ip to $APP_VERSION failed: $1"
        record_failure "tv-$ip" "$BUILD_ID"
        set_status "tv-$ip" "ERROR: TV $ip: $1 (retry in $INSTALL_RETRY min)"
    done
    echo "Jellyfin Tizen update failed: $1" >&2
    exit 1
}

load_certs || fail_all "$CERTS_ERROR"

log "Downloading $RELEASE"
download_package "$TMP/package" "$INFO"
case $? in
    0) ;;
    2)
        # Not an installation failure: the next run gets the new build
        set_status release "Build $RELEASE is being replaced by a new one: the update is done on the next run"
        [ "$REINSTALL" != 1 ] || { echo "Try again in a minute" >&2; exit 1; }
        exit 0 ;;
    *) fail_all "Download of $RELEASE failed" ;;
esac

docker_prepare || fail_all "$DOCKER_ERROR"

RC=0
[ "$REINSTALL" != 1 ] || [ "$NOT_READY" = 0 ] || RC=1

for ip in "${READY[@]}"; do
    key="tv-$ip"

    # Checked again: the image download or the installation to another TV may have taken minutes. A TV woken at
    # night is updated even if it opened Jellyfin by itself.
    visible="$INSTALL_WHEN_VISIBLE"
    ! was_woken "$ip" || visible=1

    if ! INSTALL_WHEN_VISIBLE="$visible" tv_ready "$ip" "$APP_ID"; then
        set_status "$key" "TV $ip: $TV_STATUS, update to $APP_VERSION is pending"
        if [ "$REINSTALL" = 1 ]; then
            echo "Not installed to $ip: $TV_STATUS" >&2
            RC=1
        fi
        continue
    fi

    install_log="$LOG_DIR/install-$ip-$(date +%Y%m%d-%H%M%S).log"
    set_status "$key" "TV $ip: installing $APP_VERSION, see $install_log"

    # A reinstall uninstalls the app first: if the installation fails, the TV has no app, not this build
    [ "$REINSTALL" != 1 ] || clear_installed_build "$ip"

    rc=0
    docker_install "$ip" "$TMP/package" > "$install_log" 2>&1 || rc=$?

    if [ "$rc" = 0 ]; then
        set_installed_build "$ip" "$BUILD_ID"
        clear_failure "$key"
        set_status "$key" "TV $ip: installed app version $APP_VERSION"
        notify info "Jellyfin $APP_VERSION installed on TV $ip ($RELEASE, $(env_value TIZEN_ID "$INFO" | cut -c1-7))"
    else
        reason="installation failed"
        [ "$rc" != 124 ] || reason="installation timed out after $((INSTALL_TIMEOUT / 60)) min"
        notify_failure "$ip" "Update of TV $ip to $APP_VERSION failed ($reason), see $install_log"
        record_failure "$key" "$BUILD_ID"
        set_status "$key" "ERROR: TV $ip: $reason (retry in $INSTALL_RETRY min), see $install_log"
        echo "Jellyfin Tizen installation to $ip failed, see $install_log" >&2
        RC=1
    fi

    prune_logs "install-$ip" 10
done

exit "$RC"
