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
PROFILES_FILE="${PROFILES_FILE:-$HOME/tizen-studio-data/profile/profiles.xml}"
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

# Signing profile
#
# The Tizen CLI keeps profile passwords 3DES-encrypted with a key built into it: the image's own profile
# stores "developer" as eF0GFnArm/35qusNw7gjmQ==. A plain password makes `tizen package` ask for it on a
# terminal, and `tizen security-profiles add` without a desktop keyring writes a path to a .pwd file that it
# never creates ("Invaild password"). So the profile is written here, in the CLI's own format.

TIZEN_PASSWORD_KEY="4b59414e494e594c68696a6b6c6d6e6f7071727374757677" # "KYANINYLhijklmnopqrstuvw"

encrypt_password() {
    printf '%s' "$1" | openssl enc -des-ede3 -K "$TIZEN_PASSWORD_KEY" -nosalt -a -A
}

# Fail clearly if the password doesn't open the keystore (other OpenSSL errors, e.g. old algorithms, are ignored)
check_keystore() {
    local output

    output="$(CHECK_PASSWORD="$2" openssl pkcs12 -in "$1" -noout -passin env:CHECK_PASSWORD 2>&1)" && return 0

    if grep -qiE 'mac verify|invalid password' <<< "$output"; then
        die "The password from passwords.env doesn't open $(basename "$1"): use the files and passwords.env created together"
    fi
}

SIGN=()

if [ "${USE_CUSTOM_CERT:-0}" = 1 ]; then
    command -v openssl >/dev/null || die "openssl not found in the Tizen SDK image"

    # The updater found the files, but Docker of the NAS mounts its own path: in Docker mode a CERTS_DIR outside
    # WORK_DIR (mounted at the same path) is an empty directory here
    for file in author.p12 distributor.p12; do
        [ -f "$CERTS_DIR/$file" ] || die "$file not found in $CERTS_DIR: is CERTS_DIR under WORK_DIR in Docker mode?"
    done

    check_keystore "$CERTS_DIR/author.p12" "${AUTHOR_PASSWORD:-}"
    check_keystore "$CERTS_DIR/distributor.p12" "${DISTRIBUTOR_PASSWORD:-}"

    author="$(encrypt_password "${AUTHOR_PASSWORD:-}")" || die "Can't encrypt the author password"
    distributor="$(encrypt_password "${DISTRIBUTOR_PASSWORD:-}")" || die "Can't encrypt the distributor password"
    empty="$(encrypt_password "")"

    mkdir -p "$(dirname "$PROFILES_FILE")"
    cat > "$PROFILES_FILE" <<XML
<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<profiles active="$PROFILE" version="3.1">
<profile name="$PROFILE">
<profileitem ca="" distributor="0" key="$CERTS_DIR/author.p12" password="$author" rootca=""/>
<profileitem ca="" distributor="1" key="$CERTS_DIR/distributor.p12" password="$distributor" rootca=""/>
<profileitem ca="" distributor="2" key="" password="$empty" rootca=""/>
</profile>
</profiles>
XML

    echo "Signing with the certificate from $CERTS_DIR"
    SIGN=(-s "$PROFILE")
else
    echo "Signing with the sample Tizen developer certificate"
fi

# Sign a copy: the package is mounted read-only
WORK="$(mktemp -d)"
cp -a "$PACKAGE_DIR/." "$WORK/"
mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/*.wgt

rc=0
run_limited "$TIZEN_TIMEOUT" tizen package -t wgt "${SIGN[@]}" -o "$OUT_DIR" -- "$WORK" </dev/null || rc=$?
rm -rf "$WORK"

shopt -s nullglob
WGTS=("$OUT_DIR"/*.wgt)
[ "$rc" != 124 ] || die "Packaging timed out after $((TIZEN_TIMEOUT / 60)) min"
[ ${#WGTS[@]} -gt 0 ] || die "Packaging failed (wrong certificate password?)"
WGT="${WGTS[0]}"
echo "Package: $(basename "$WGT")"

# Connect

[ -n "${TV_IP:-}" ] || die "TV_IP is not set"
connect_tv

echo "Connected: $SERIAL (${NAME:-unknown})"

# Install permit of the Samsung certificate ("Permit to install applications" in Tizen Studio). Newer TVs don't
# need it and may not allow writing it, so it's best effort.
if [ -f "$CERTS_DIR/device-profile.xml" ]; then
    if run_limited "$SDB_TIMEOUT" sdb -s "$SERIAL" push "$CERTS_DIR/device-profile.xml" /home/developer/device-profile.xml >/dev/null 2>&1; then
        echo "Pushed device-profile.xml (install permit)"
    else
        echo "device-profile.xml not pushed (not needed on newer TVs)"
    fi
fi

# Install

if [ "${REINSTALL:-0}" = 1 ]; then
    # TVs take the application id here, not the package id
    echo "Uninstalling $APP_ID"
    UNINSTALL="$(run_limited "$TIZEN_TIMEOUT" tizen uninstall -p "$APP_ID" -t "$NAME" 2>&1 </dev/null)" || true
    if grep -qi 'uninstall completed' <<< "$UNINSTALL"; then
        echo "Uninstalled $APP_ID"
    else
        echo "Not uninstalled (not installed?): $(grep -v '^[[:space:]-]*$' <<< "$UNINSTALL" | grep -viE 'platform log view|total time' | tail -1)"
    fi
fi

# Tizen CLI may exit with 0 on failure: check the output
rc=0
OUTPUT="$(cd "$OUT_DIR" && run_limited "$TIZEN_TIMEOUT" tizen install -n "$(basename "$WGT")" -t "$NAME" 2>&1 </dev/null)" || rc=$?
echo "$OUTPUT"

disconnect_tv

[ "$rc" != 124 ] || die "Installation timed out after $((TIZEN_TIMEOUT / 60)) min (the TV stopped answering?)"

if grep -qiE 'install failed|failed to install' <<< "$OUTPUT"; then
    if grep -qi 'author certificate not match' <<< "$OUTPUT"; then
        echo "HINT: The TV has Jellyfin signed by another certificate (from the Samsung store or an older build)." >&2
        echo "HINT: Run once with --reinstall, or delete Jellyfin on the TV (Apps -> Jellyfin -> Delete) and try again." >&2
    elif grep -qi 'certificate' <<< "$OUTPUT"; then
        echo "HINT: Certificate problem. On Tizen 8+ use a Samsung certificate with the DUID of this TV (--certs)." >&2
    fi
    die "Installation failed"
fi

grep -qiE 'install completed|successfully installed' <<< "$OUTPUT" || die "Installation result is unknown"

echo "Installed $APP_ID"
