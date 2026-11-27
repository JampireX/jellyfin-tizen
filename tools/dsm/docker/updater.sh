#!/bin/bash
#
# `updater` in the Docker image: runs jellyfin-tizen-updater.sh with the settings from the environment.
# Extra arguments are passed on, e.g. `docker exec -it jellyfin-tizen-updater updater --duid`.
#
# Environment (see compose.yaml):
#   TV_IP                  TV address(es), separated by spaces or commas (required)
#   JELLYFIN_SERVER        Jellyfin server URL, e.g. http://127.0.0.1:8096: install the build for its version
#   WEB_REF                Without JELLYFIN_SERVER: Jellyfin Web tag of the build (default: latest release)
#   REPO                   GitHub repository with the builds (default: JampireX/jellyfin-tizen)
#   WORK_DIR               Data directory, mounted at the same path as on the NAS (default: /volume1/docker/jellyfin-tizen)
#   CERTS_DIR              Certificate directory (default: $WORK_DIR/certs)
#   CERT_PASSWORD          Certificate password, if not in $CERTS_DIR/passwords.env
#   INSTALL_RETRY          Minutes before retrying a failed installation (default: 30)
#   INSTALL_WHEN_VISIBLE   1: install even if Jellyfin is on the TV screen
#   REMOVE_IMAGE           1: remove the Tizen SDK image after use
#   NOTIFY                 0: no DSM notifications
#   UPDATE_CHANNEL         build (default): every build; release: only stable releases
#   WAKE_HOURS             e.g. 3-5: wake TVs that are off for an update within these hours (Wake-on-LAN), then turn
#                          them off again (run `updater --pair-tv` once)
#   TV_MAC                 MAC addresses for Wake-on-LAN, `IP=MAC` separated by spaces or commas (default: learnt)

set -uo pipefail

APP_DIR="${JELLYFIN_TIZEN_APP_DIR:-/app}" # override for tests
WORK_DIR="${WORK_DIR:-/volume1/docker/jellyfin-tizen}"
CERTS_DIR="${CERTS_DIR:-$WORK_DIR/certs}"

die() {
    echo "ERROR: $*" >&2
    exit 1
}

case " $* " in
    *" --help "*|*" -h "*) exec bash "$APP_DIR/jellyfin-tizen-updater.sh" --help ;;
    *" --test-notify "*) ;;
    *) [ -n "${TV_IP:-}" ] || die "Set TV_IP (the address of the TV) in the environment of the container" ;;
esac

args=(--work "$WORK_DIR")

tvs="${TV_IP:-}"
for ip in ${tvs//,/ }; do # word splitting on purpose
    args+=(--tv "$ip")
done

[ -z "${JELLYFIN_SERVER:-}" ] || args+=(--server "$JELLYFIN_SERVER")
[ -z "${WEB_REF:-}" ] || args+=(--web-ref "$WEB_REF")
[ -z "${REPO:-}" ] || args+=(--repo "$REPO")
[ -z "${INSTALL_RETRY:-}" ] || args+=(--install-retry "$INSTALL_RETRY")
[ "${INSTALL_WHEN_VISIBLE:-0}" != 1 ] || args+=(--install-when-visible)
[ "${REMOVE_IMAGE:-0}" != 1 ] || args+=(--remove-image)
[ "${NOTIFY:-1}" != 0 ] || args+=(--no-notify)
[ -z "${UPDATE_CHANNEL:-}" ] || args+=(--channel "$UPDATE_CHANNEL")
[ -z "${WAKE_HOURS:-}" ] || args+=(--wake "$WAKE_HOURS")

macs="${TV_MAC:-}"
for mac in ${macs//,/ }; do # word splitting on purpose
    args+=(--tv-mac "$mac")
done

if [ -f "$CERTS_DIR/author.p12" ]; then
    args+=(--certs "$CERTS_DIR")
elif [[ ! " $* " =~ \ --(duid|pair-tv|wake-test)\  ]]; then
    echo "WARNING: No certificate in $CERTS_DIR: using the sample Tizen certificate, which Tizen 8+ TVs refuse" >&2
fi

mkdir -p "$WORK_DIR" || die "Can't create $WORK_DIR"

# The SDK container is started by the Docker daemon of the NAS: the scripts it runs must be on a path of the NAS
SCRIPTS="$WORK_DIR/.scripts"
rm -rf "$SCRIPTS.new"
mkdir -p "$SCRIPTS.new" && cp -R "$APP_DIR/container" "$SCRIPTS.new/" || die "Can't copy the scripts to $WORK_DIR"
rm -rf "$SCRIPTS" && mv "$SCRIPTS.new" "$SCRIPTS" || die "Can't copy the scripts to $WORK_DIR"
export JELLYFIN_TIZEN_CONTAINER_DIR="$SCRIPTS/container"

# DSM notifications are sent on the NAS through Docker, with this image
if [ -z "${JELLYFIN_TIZEN_SELF_IMAGE:-}" ]; then
    JELLYFIN_TIZEN_SELF_IMAGE="$(docker inspect --format '{{.Image}}' "${CONTAINER_NAME:-jellyfin-tizen-updater}" 2>/dev/null || true)"
    export JELLYFIN_TIZEN_SELF_IMAGE
fi

exec bash "$APP_DIR/jellyfin-tizen-updater.sh" "${args[@]}" "$@"
