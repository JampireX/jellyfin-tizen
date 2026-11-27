#!/bin/bash
#
# Build Jellyfin for Tizen and install it to a Samsung TV from Synology DSM (Container Manager / Docker).
#
# Requirements:
#   - DSM 7.2+ with Container Manager, x86_64 NAS (the Tizen SDK image is amd64 only), 4 GB+ RAM recommended
#   - Run as root: `sudo -i` over SSH, or Task Scheduler with user `root`
#   - TV in Developer Mode with "Host PC IP" set to the IP of this NAS
#
# Usage:
#   jellyfin-tizen-dsm.sh <TV_IP> [options]     Build and install
#   jellyfin-tizen-dsm.sh --build-only [options]
#   jellyfin-tizen-dsm.sh <TV_IP> --install-only [options]
#
# Options:
#   --work DIR          Working directory (default: /volume1/docker/jellyfin-tizen)
#   --web-ref REF       Jellyfin Web branch or tag, must match the server version (default: release-12.z)
#   --repo URL          Jellyfin Tizen repository (default: https://github.com/JampireX/jellyfin-tizen.git)
#   --branch NAME       Jellyfin Tizen branch (default: master)
#   --source DIR        Use local Jellyfin Tizen sources instead of --repo/--branch
#   --certs DIR         Directory with author.p12 + distributor.p12 (Samsung certificate) and,
#                       optionally, device-profile.xml (pushed to the TV) and passwords.env
#   --node-memory MB    Node.js heap limit for the Jellyfin Web build (e.g. 3072)
#   --build-only        Only build (no TV needed)
#   --install-only      Don't rebuild: sign and install the last build
#   --reinstall         Uninstall the app first (required when the signing certificate changed)
#   --no-launch         Don't launch the app after the installation
#   --force             Don't check Developer Mode / Host PC IP of the TV
#   --keep-image        Keep the Docker images. By default they are removed after use (~2 GB)
#                       and downloaded again next time
#
# Certificate passwords are taken from environment variables AUTHOR_PASSWORD and DISTRIBUTOR_PASSWORD
# (or CERT_PASSWORD for both), or from <certs>/passwords.env with lines like `AUTHOR_PASSWORD=...`.
# Without --certs, the sample Tizen developer certificate is used: TVs with Tizen 8+ may refuse it.
#
# The last build is kept in <work>/package, its versions in <work>/build-info.env.

set -euo pipefail

# Docker lives in /usr/local/bin on DSM, which is not in PATH of Task Scheduler
export PATH="$PATH:/usr/local/bin:/usr/syno/bin"

NODE_IMAGE="node:24-bookworm"
TIZEN_IMAGE="vitalets/tizen-webos-sdk:3.0"

TV_IP=""
WORK_DIR="/volume1/docker/jellyfin-tizen"
WEB_REF="release-12.z"
TIZEN_REPO="https://github.com/JampireX/jellyfin-tizen.git"
TIZEN_BRANCH="master"
TIZEN_SOURCE=""
SOURCE_ID=""
CERTS_DIR=""
NODE_MEMORY=""
BUILD=1
INSTALL=1
REINSTALL=0
LAUNCH=1
FORCE=0
KEEP_IMAGE=0

log() {
    echo "[$(date '+%H:%M:%S')] $*"
}

die() {
    echo "ERROR: $*" >&2
    exit 1
}

# Remove a Docker image after use (unless --keep-image) to free disk space
remove_image() {
    [ "$KEEP_IMAGE" != 1 ] || return 0

    if docker image inspect "$1" >/dev/null 2>&1; then
        log "Removing Docker image $1"
        docker rmi "$1" >/dev/null || log "WARNING: Can't remove Docker image $1"
    fi
}

usage() {
    sed -n '3,36p' "$0" | sed 's/^# \{0,1\}//'
    exit "${1:-0}"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --work) WORK_DIR="${2:?}"; shift 2 ;;
        --web-ref|--web-branch) WEB_REF="${2:?}"; shift 2 ;;
        --repo) TIZEN_REPO="${2:?}"; shift 2 ;;
        --branch) TIZEN_BRANCH="${2:?}"; shift 2 ;;
        --source) TIZEN_SOURCE="${2:?}"; shift 2 ;;
        --source-id) SOURCE_ID="${2:?}"; shift 2 ;; # used by the updater
        --certs) CERTS_DIR="${2:?}"; shift 2 ;;
        --node-memory) NODE_MEMORY="${2:?}"; shift 2 ;;
        --build-only) INSTALL=0; shift ;;
        --install-only|--skip-build) BUILD=0; shift ;;
        --reinstall) REINSTALL=1; shift ;;
        --no-launch) LAUNCH=0; shift ;;
        --force) FORCE=1; shift ;;
        --keep-image) KEEP_IMAGE=1; shift ;;
        -h|--help) usage 0 ;;
        -*) echo "Unknown option: $1" >&2; usage 1 ;;
        *)
            [ -z "$TV_IP" ] || die "Unexpected argument: $1"
            TV_IP="$1"; shift ;;
    esac
done

[ "$BUILD" = 1 ] || [ "$INSTALL" = 1 ] || die "--build-only and --install-only can't be used together"

if [ "$INSTALL" = 1 ]; then
    [ -n "$TV_IP" ] || usage 1
    [[ "$TV_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "Invalid TV IP address: $TV_IP"
fi

[[ -z "$NODE_MEMORY" || "$NODE_MEMORY" =~ ^[0-9]+$ ]] || die "Invalid --node-memory: $NODE_MEMORY"

# Pre-flight checks

[ "$(id -u)" -eq 0 ] || die "Run as root (sudo -i): Docker on DSM requires root."
command -v docker >/dev/null || die "Docker not found. Install Container Manager from the Package Center."
docker info >/dev/null 2>&1 || die "Docker is not running. Start Container Manager."
[ "$(uname -m)" = "x86_64" ] || die "Tizen SDK requires an x86_64 NAS (this one is $(uname -m)). Build the app on a PC instead (see README)."

if [ -n "$TIZEN_SOURCE" ]; then
    TIZEN_SOURCE="$(cd "$TIZEN_SOURCE" && pwd)" || die "Source directory not found: $TIZEN_SOURCE"
    [ -f "$TIZEN_SOURCE/config.xml" ] || die "Not a Jellyfin Tizen source directory: $TIZEN_SOURCE"
fi

USE_CUSTOM_CERT=0

if [ "$INSTALL" = 1 ] && [ -n "$CERTS_DIR" ]; then
    CERTS_DIR="$(cd "$CERTS_DIR" && pwd)" || die "Certificate directory not found: $CERTS_DIR"
    [ -f "$CERTS_DIR/author.p12" ] || die "author.p12 not found in $CERTS_DIR"
    [ -f "$CERTS_DIR/distributor.p12" ] || die "distributor.p12 not found in $CERTS_DIR"

    if [ -f "$CERTS_DIR/passwords.env" ]; then
        # Parse KEY=VALUE lines instead of sourcing the file
        while IFS='=' read -r key value || [ -n "$key" ]; do
            value="${value%$'\r'}"
            case "$key" in
                AUTHOR_PASSWORD) AUTHOR_PASSWORD="${AUTHOR_PASSWORD:-$value}" ;;
                DISTRIBUTOR_PASSWORD) DISTRIBUTOR_PASSWORD="${DISTRIBUTOR_PASSWORD:-$value}" ;;
                CERT_PASSWORD) CERT_PASSWORD="${CERT_PASSWORD:-$value}" ;;
            esac
        done < "$CERTS_DIR/passwords.env"
    fi

    AUTHOR_PASSWORD="${AUTHOR_PASSWORD:-${CERT_PASSWORD:-}}"
    DISTRIBUTOR_PASSWORD="${DISTRIBUTOR_PASSWORD:-${CERT_PASSWORD:-$AUTHOR_PASSWORD}}"
    [ -n "$AUTHOR_PASSWORD" ] || die "Certificate password is not set (AUTHOR_PASSWORD / CERT_PASSWORD or $CERTS_DIR/passwords.env)"

    USE_CUSTOM_CERT=1
elif [ "$INSTALL" = 1 ]; then
    log "No --certs given: using the sample Tizen developer certificate"
fi

export AUTHOR_PASSWORD="${AUTHOR_PASSWORD:-}" DISTRIBUTOR_PASSWORD="${DISTRIBUTOR_PASSWORD:-}"

get_local_ips() {
    if command -v ip >/dev/null; then
        ip -4 -o addr show | awk '{ split($4, a, "/"); print a[1] }'
    elif command -v ifconfig >/dev/null; then
        ifconfig | sed -n 's/.*inet addr:\([0-9.]*\).*/\1/p; s/.*inet \([0-9.]*\) .*/\1/p'
    else
        awk '/32 host/ { print ip } { ip = $2 }' /proc/net/fib_trie 2>/dev/null | sort -u
    fi
}

check_tv() {
    local info dev_mode dev_ip name local_ips

    log "Checking TV $TV_IP"

    if ! info="$(curl -fsS --max-time 5 "http://$TV_IP:8001/api/v2/" 2>/dev/null)"; then
        log "WARNING: Can't get TV info from http://$TV_IP:8001/api/v2/ (TV off or different API). Continuing."
        return
    fi

    dev_mode="$(echo "$info" | grep -o '"developerMode" *: *"[^"]*"' | cut -d'"' -f4 || true)"
    dev_ip="$(echo "$info" | grep -o '"developerIP" *: *"[^"]*"' | cut -d'"' -f4 || true)"
    name="$(echo "$info" | grep -o '"modelName" *: *"[^"]*"' | head -1 | cut -d'"' -f4 || true)"

    log "TV: ${name:-unknown model}, Developer Mode: ${dev_mode:-?}, Host PC IP: ${dev_ip:-?}"

    [ "$dev_mode" != "0" ] || die "Developer Mode is off on the TV. Apps -> 12345 -> Developer Mode On, Host PC IP = this NAS, then restart the TV."

    local_ips="$(get_local_ips)"

    if [ -n "$dev_ip" ] && ! grep -qx "$dev_ip" <<< "$local_ips"; then
        die "Host PC IP on the TV ($dev_ip) is not an address of this NAS ($(grep -v '^127\.' <<< "$local_ips" | tr '\n' ' ')). Fix it on the TV (Apps -> 12345) and restart the TV, or use --force."
    fi
}

if [ "$INSTALL" = 1 ] && [ "$FORCE" != 1 ]; then
    check_tv
fi

mkdir -p "$WORK_DIR"/{src,out,npm-cache}

# Build Jellyfin Web + Jellyfin Tizen

if [ "$BUILD" = 1 ]; then
    log "Building Jellyfin Web ($WEB_REF) and Jellyfin Tizen (${TIZEN_SOURCE:-$TIZEN_REPO $TIZEN_BRANCH})"

    BUILD_ARGS=(--rm -i --network host -v "$WORK_DIR:/work" -e "npm_config_cache=/work/npm-cache"
        -e WEB_REF="$WEB_REF" -e TIZEN_REPO="$TIZEN_REPO" -e TIZEN_BRANCH="$TIZEN_BRANCH" -e SOURCE_ID="$SOURCE_ID")

    if [ -n "$TIZEN_SOURCE" ]; then
        BUILD_ARGS+=(-v "$TIZEN_SOURCE:/tizen-src:ro" -e LOCAL_SOURCE=1)
    fi

    if [ -n "$NODE_MEMORY" ]; then
        BUILD_ARGS+=(-e NODE_OPTIONS="--max-old-space-size=$NODE_MEMORY")
    fi

    rc=0
    docker run "${BUILD_ARGS[@]}" --entrypoint bash "$NODE_IMAGE" -s <<'EOF' || rc=$?
set -euo pipefail

# Clone or update a repository to the given branch or tag
sync_repo() {
    local url="$1" ref="$2" dir="$3"

    if [ -d "$dir/.git" ]; then
        git -C "$dir" remote set-url origin "$url"
        git -C "$dir" fetch -q --depth 1 origin "$ref" || { echo "ERROR: '$ref' not found in $url" >&2; exit 1; }
        git -C "$dir" reset -q --hard FETCH_HEAD
        git -C "$dir" clean -q -fdx
    else
        rm -rf "$dir"
        git clone -q --depth 1 --branch "$ref" "$url" "$dir" || { echo "ERROR: '$ref' not found in $url (is the branch pushed?)" >&2; exit 1; }
    fi

    echo "$dir: $(git -C "$dir" log -1 --format='%h %cd %s' --date=short)"
}

echo "Node.js $(node --version), npm $(npm --version)"

sync_repo https://github.com/jellyfin/jellyfin-web.git "$WEB_REF" /work/src/jellyfin-web
cd /work/src/jellyfin-web
npm ci --no-audit --no-fund
USE_SYSTEM_FONTS=1 npm run build:production

if [ "${LOCAL_SOURCE:-0}" = 1 ]; then
    rm -rf /work/src/jellyfin-tizen
    mkdir -p /work/src/jellyfin-tizen
    tar -C /tizen-src --exclude=./node_modules --exclude=./www --exclude=./.git -cf - . | tar -C /work/src/jellyfin-tizen -xf -
    TIZEN_ID="${SOURCE_ID:-local}"
else
    sync_repo "$TIZEN_REPO" "$TIZEN_BRANCH" /work/src/jellyfin-tizen
    TIZEN_ID="$(git -C /work/src/jellyfin-tizen rev-parse HEAD)"
fi

cd /work/src/jellyfin-tizen
JELLYFIN_WEB_DIR=/work/src/jellyfin-web/dist npm ci --no-audit --no-fund

# Stage the app files and write the build info (shared with the Build workflow)
[ -f tools/package.sh ] || { echo "ERROR: tools/package.sh not found: this Jellyfin Tizen revision is not supported" >&2; exit 1; }
rm -rf /work/stage
WEB_REF="$WEB_REF" TIZEN_ID="$TIZEN_ID" bash tools/package.sh /work/src/jellyfin-web /work/stage
rm -rf /work/package.new
mv /work/stage/package /work/package.new
mv /work/stage/build-info.env /work/build-info.env.new
rm -rf /work/stage

# Replace the previous build atomically
rm -rf /work/package.old
[ ! -d /work/package ] || mv /work/package /work/package.old
mv /work/package.new /work/package
mv /work/build-info.env.new /work/build-info.env
rm -rf /work/package.old

echo "Built: $(grep -E '^(WEB_REF|WEB_VERSION|APP_VERSION)=' /work/build-info.env | tr '\n' ' ')"
EOF

    remove_image "$NODE_IMAGE"
    [ "$rc" = 0 ] || die "Build failed"
fi

[ "$INSTALL" = 1 ] || { log "Build done"; exit 0; }

[ -f "$WORK_DIR/package/config.xml" ] || die "No build in $WORK_DIR/package: run without --install-only first"

# Sign and install

log "Packaging and installing to $TV_IP"

TIZEN_ARGS=(--rm -i --network host -v "$WORK_DIR:/work"
    -e TV_IP="$TV_IP" -e REINSTALL="$REINSTALL" -e LAUNCH="$LAUNCH" -e USE_CUSTOM_CERT="$USE_CUSTOM_CERT"
    -e AUTHOR_PASSWORD -e DISTRIBUTOR_PASSWORD)

if [ -n "$CERTS_DIR" ]; then
    TIZEN_ARGS+=(-v "$CERTS_DIR:/certs:ro")
fi

rc=0
docker run "${TIZEN_ARGS[@]}" --entrypoint bash "$TIZEN_IMAGE" -s <<'EOF' || rc=$?
set -euo pipefail
export PATH="$PATH:/tizen-studio/tools:/tizen-studio/tools/ide/bin"

xml_escape() {
    local s="$1"
    s="${s//&/&amp;}"; s="${s//</&lt;}"; s="${s//>/&gt;}"; s="${s//\"/&quot;}"
    printf '%s' "$s"
}

SIGN=()

if [ "$USE_CUSTOM_CERT" = 1 ]; then
    cat > /home/developer/tizen-studio-data/profile/profiles.xml <<XML
<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<profiles active="custom" version="3.1">
<profile name="custom">
<profileitem ca="" distributor="0" key="/certs/author.p12" password="$(xml_escape "$AUTHOR_PASSWORD")" rootca=""/>
<profileitem ca="" distributor="1" key="/certs/distributor.p12" password="$(xml_escape "$DISTRIBUTOR_PASSWORD")" rootca=""/>
<profileitem ca="" distributor="2" key="" password="" rootca=""/>
</profile>
</profiles>
XML
    SIGN=(-s custom)
fi

APP_ID="$(sed -n 's/.*<tizen:application[^>]* id="\([^"]*\)".*/\1/p' /work/package/config.xml | head -1)"
PACKAGE_ID="${APP_ID%%.*}"
[ -n "$APP_ID" ] || { echo "ERROR: Can't read application id from config.xml" >&2; exit 1; }

# Sign a copy, so that the staged files stay clean
rm -rf /tmp/package /work/out/*.wgt
cp -a /work/package /tmp/package
tizen package -t wgt "${SIGN[@]}" -o /work/out -- /tmp/package

shopt -s nullglob
WGTS=(/work/out/*.wgt)
[ ${#WGTS[@]} -gt 0 ] || { echo "ERROR: Packaging failed (wrong certificate password?)" >&2; exit 1; }
WGT="${WGTS[0]}"
echo "Package: $WGT ($(du -h "$WGT" | cut -f1))"

sdb connect "$TV_IP" || true

DEVICE="$(sdb devices | awk -v ip="$TV_IP" '$1 == ip || index($1, ip ":") == 1 { print $1, $2, $3; exit }')"
read -r SERIAL STATE NAME <<< "$DEVICE" || true

if [ -z "${SERIAL:-}" ] || [ "$STATE" != "device" ]; then
    sdb devices
    echo "ERROR: Can't connect to the TV. Check Developer Mode, Host PC IP (must be this NAS) and restart the TV." >&2
    exit 1
fi

echo "Connected: $SERIAL ($NAME)"

if [ -f /certs/device-profile.xml ]; then
    echo "Pushing device-profile.xml (install permit for the Samsung certificate)"
    sdb -s "$SERIAL" push /certs/device-profile.xml /home/developer
fi

if [ "$REINSTALL" = 1 ]; then
    echo "Uninstalling $PACKAGE_ID"
    tizen uninstall -p "$PACKAGE_ID" -t "$NAME" || true
fi

# Tizen CLI may exit with 0 on failure: check the output
OUTPUT="$(cd /work/out && tizen install -n "$(basename "$WGT")" -t "$NAME" 2>&1)" || true
echo "$OUTPUT"

if echo "$OUTPUT" | grep -qiE 'install failed|failed to install|error'; then
    if echo "$OUTPUT" | grep -qi 'certificate'; then
        echo "HINT: Certificate problem. On Tizen 8+ use a Samsung certificate (--certs). If the app was installed with another certificate, add --reinstall." >&2
    fi
    echo "ERROR: Installation failed" >&2
    exit 1
fi

echo "$OUTPUT" | grep -qiE 'install completed|successfully installed' || { echo "ERROR: Installation result is unknown" >&2; exit 1; }

if [ "$LAUNCH" = 1 ]; then
    tizen run -p "$APP_ID" -t "$NAME" || echo "WARNING: Can't launch $APP_ID"
fi

sdb disconnect "$TV_IP" >/dev/null 2>&1 || true
EOF

remove_image "$TIZEN_IMAGE"
[ "$rc" = 0 ] || die "Installation failed"

log "Done: Jellyfin is installed on $TV_IP"
