#!/bin/bash
#
# Runs inside the Tizen SDK container (vitalets/tizen-webos-sdk): signs the app and installs it to the TV.
#
# Environment:
#   TV_IP                 TV address
#   USE_CUSTOM_CERT       1: sign with /certs/author.p12 + distributor.p12, 0: sample Tizen certificate
#   AUTHOR_PASSWORD, DISTRIBUTOR_PASSWORD
#   REINSTALL             1: uninstall the app first (required when the certificate changed)
# Mounts:
#   /work/package (ro)    app files
#   /work/out             signed package
#   /certs (ro)           certificate, optional device-profile.xml (install permit)

set -euo pipefail
export PATH="$PATH:/tizen-studio/tools:/tizen-studio/tools/ide/bin"

# Overrides are for tests only
PACKAGE_DIR="${PACKAGE_DIR:-/work/package}"
OUT_DIR="${OUT_DIR:-/work/out}"
CERTS_DIR="${CERTS_DIR:-/certs}"
PROFILES_FILE="${PROFILES_FILE:-$HOME/tizen-studio-data/profile/profiles.xml}"

die() {
    echo "ERROR: $*" >&2
    exit 1
}

# bash 5.2+ treats `&` in a replacement as the matched text: turn it off
shopt -u patsub_replacement 2>/dev/null || true

xml_escape() {
    local s="$1"
    s="${s//&/&amp;}"; s="${s//</&lt;}"; s="${s//>/&gt;}"; s="${s//\"/&quot;}"
    printf '%s' "$s"
}

[ -n "${TV_IP:-}" ] || die "TV_IP is not set"
[ -f "$PACKAGE_DIR/config.xml" ] || die "No app in $PACKAGE_DIR"

APP_ID="$(sed -n 's/.*<tizen:application[^>]* id="\([^"]*\)".*/\1/p' "$PACKAGE_DIR/config.xml" | head -1)"
[ -n "$APP_ID" ] || die "Can't read application id from config.xml"
PACKAGE_ID="${APP_ID%%.*}"

# Signing profile

SIGN=()

if [ "${USE_CUSTOM_CERT:-0}" = 1 ]; then
    mkdir -p "$(dirname "$PROFILES_FILE")"
    cat > "$PROFILES_FILE" <<XML
<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<profiles active="custom" version="3.1">
<profile name="custom">
<profileitem ca="" distributor="0" key="$CERTS_DIR/author.p12" password="$(xml_escape "${AUTHOR_PASSWORD:-}")" rootca=""/>
<profileitem ca="" distributor="1" key="$CERTS_DIR/distributor.p12" password="$(xml_escape "${DISTRIBUTOR_PASSWORD:-}")" rootca=""/>
<profileitem ca="" distributor="2" key="" password="" rootca=""/>
</profile>
</profiles>
XML
    SIGN=(-s custom)
    echo "Signing with the certificate from $CERTS_DIR"
else
    echo "Signing with the sample Tizen developer certificate"
fi

# Sign a copy: the package is mounted read-only
WORK="$(mktemp -d)"
cp -a "$PACKAGE_DIR/." "$WORK/"
mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/*.wgt

tizen package -t wgt "${SIGN[@]}" -o "$OUT_DIR" -- "$WORK"
rm -rf "$WORK"

shopt -s nullglob
WGTS=("$OUT_DIR"/*.wgt)
[ ${#WGTS[@]} -gt 0 ] || die "Packaging failed (wrong certificate password?)"
WGT="${WGTS[0]}"
echo "Package: $(basename "$WGT")"

# Connect

sdb connect "$TV_IP" || true

read -r SERIAL STATE NAME <<< "$(sdb devices | awk -v ip="$TV_IP" '$1 == ip || index($1, ip ":") == 1 { print $1, $2, $3; exit }')" || true

if [ -z "${SERIAL:-}" ] || [ "${STATE:-}" != "device" ]; then
    sdb devices || true
    die "Can't connect to the TV. Check Developer Mode, Host PC IP (must be this NAS) and restart the TV"
fi

echo "Connected: $SERIAL (${NAME:-unknown})"

if [ -f "$CERTS_DIR/device-profile.xml" ]; then
    echo "Pushing device-profile.xml (install permit for the Samsung certificate)"
    sdb -s "$SERIAL" push "$CERTS_DIR/device-profile.xml" /home/developer
fi

# Install

if [ "${REINSTALL:-0}" = 1 ]; then
    echo "Uninstalling $PACKAGE_ID"
    tizen uninstall -p "$PACKAGE_ID" -t "$NAME" || true
fi

# Tizen CLI may exit with 0 on failure: check the output
OUTPUT="$(cd "$OUT_DIR" && tizen install -n "$(basename "$WGT")" -t "$NAME" 2>&1)" || true
echo "$OUTPUT"

sdb disconnect "$TV_IP" >/dev/null 2>&1 || true

if grep -qiE 'install failed|failed to install' <<< "$OUTPUT"; then
    if grep -qi 'certificate' <<< "$OUTPUT"; then
        echo "HINT: Certificate problem. On Tizen 8+ use a Samsung certificate with the DUID of this TV (--certs)." >&2
        echo "HINT: If the app was installed with another certificate, run once with --reinstall." >&2
    fi
    die "Installation failed"
fi

grep -qiE 'install completed|successfully installed' <<< "$OUTPUT" || die "Installation result is unknown"

echo "Installed $APP_ID"
