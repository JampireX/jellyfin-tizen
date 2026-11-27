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

# shellcheck source=connect.sh
. "$(dirname "${BASH_SOURCE[0]}")/connect.sh"

# Overrides are for tests only
PACKAGE_DIR="${PACKAGE_DIR:-/work/package}"
OUT_DIR="${OUT_DIR:-/work/out}"
CERTS_DIR="${CERTS_DIR:-/certs}"
CLI_LOG="${CLI_LOG:-$HOME/tizen-studio-data/cli/logs/cli.log}"
PROFILE="jellyfin"

# bash 5.2+ treats `&` in a replacement as the matched text: turn it off
shopt -u patsub_replacement 2>/dev/null || true

# On failure show the end of the Tizen CLI log (it's gone with the container), without the passwords
show_cli_log() {
    local rc=$? text secret

    if [ "$rc" != 0 ] && [ -s "$CLI_LOG" ]; then
        text="$(tail -n 40 "$CLI_LOG")"
        for secret in "${AUTHOR_PASSWORD:-}" "${DISTRIBUTOR_PASSWORD:-}"; do
            [ -z "$secret" ] || text="${text//"$secret"/***}"
        done
        printf '\n--- %s (last 40 lines) ---\n%s\n' "$CLI_LOG" "$text" >&2
    fi
}

trap show_cli_log EXIT

[ -f "$PACKAGE_DIR/config.xml" ] || die "No app in $PACKAGE_DIR"

APP_ID="$(sed -n 's/.*<tizen:application[^>]* id="\([^"]*\)".*/\1/p' "$PACKAGE_DIR/config.xml" | head -1)"
[ -n "$APP_ID" ] || die "Can't read application id from config.xml"
PACKAGE_ID="${APP_ID%%.*}"

# Signing profile: created by the CLI itself, which stores the passwords in its own format
# (a plain password in profiles.xml makes `tizen package` ask for it on a terminal)

SIGN=()

if [ "${USE_CUSTOM_CERT:-0}" = 1 ]; then
    # The CLI writes password files next to the keystores: /certs is read-only
    KEYS="$(mktemp -d)"
    cp "$CERTS_DIR/author.p12" "$CERTS_DIR/distributor.p12" "$KEYS/"

    echo "Signing with the certificate from $CERTS_DIR"
    tizen security-profiles add -n "$PROFILE" \
        -a "$KEYS/author.p12" -p "${AUTHOR_PASSWORD:-}" \
        -d "$KEYS/distributor.p12" -dp "${DISTRIBUTOR_PASSWORD:-}" </dev/null \
        || die "Can't create the signing profile (wrong certificate password?)"
    SIGN=(-s "$PROFILE")
else
    echo "Signing with the sample Tizen developer certificate"
fi

# Sign a copy: the package is mounted read-only
WORK="$(mktemp -d)"
cp -a "$PACKAGE_DIR/." "$WORK/"
mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/*.wgt

tizen package -t wgt "${SIGN[@]}" -o "$OUT_DIR" -- "$WORK" </dev/null || true
rm -rf "$WORK" "${KEYS:-}"

shopt -s nullglob
WGTS=("$OUT_DIR"/*.wgt)
[ ${#WGTS[@]} -gt 0 ] || die "Packaging failed (wrong certificate password?)"
WGT="${WGTS[0]}"
echo "Package: $(basename "$WGT")"

# Connect

[ -n "${TV_IP:-}" ] || die "TV_IP is not set"
connect_tv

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

disconnect_tv

if grep -qiE 'install failed|failed to install' <<< "$OUTPUT"; then
    if grep -qi 'certificate' <<< "$OUTPUT"; then
        echo "HINT: Certificate problem. On Tizen 8+ use a Samsung certificate with the DUID of this TV (--certs)." >&2
        echo "HINT: If the app was installed with another certificate, run once with --reinstall." >&2
    fi
    die "Installation failed"
fi

grep -qiE 'install completed|successfully installed' <<< "$OUTPUT" || die "Installation result is unknown"

echo "Installed $APP_ID"
