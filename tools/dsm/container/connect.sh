#!/bin/bash
# Sourced by the scripts that run inside the Tizen SDK container: connection to the TV over sdb.

export PATH="$PATH:/tizen-studio/tools:/tizen-studio/tools/ide/bin"

die() {
    echo "ERROR: $*" >&2
    exit 1
}

# Connect to TV_IP. Sets SERIAL and NAME.
connect_tv() {
    local state

    [ -n "${TV_IP:-}" ] || die "TV_IP is not set"

    sdb connect "$TV_IP" >/dev/null 2>&1 || true

    # The serial is `ip:port`; don't match another TV whose IP starts the same
    read -r SERIAL state NAME <<< "$(sdb devices | awk -v ip="$TV_IP" '$1 == ip || index($1, ip ":") == 1 { print $1, $2, $3; exit }')" || true

    if [ -z "${SERIAL:-}" ] || [ "${state:-}" != "device" ]; then
        sdb devices || true
        die "Can't connect to the TV. Check Developer Mode, Host PC IP (must be this NAS) and restart the TV"
    fi
}

disconnect_tv() {
    sdb disconnect "$TV_IP" >/dev/null 2>&1 || true
}
