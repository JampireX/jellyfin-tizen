#!/bin/bash
# Sourced by the scripts that run inside the Tizen SDK container: connection to the TV over sdb.

export PATH="$PATH:/tizen-studio/tools:/tizen-studio/tools/ide/bin"

# Time limits of the sdb and Tizen CLI calls, seconds: a TV that stops answering must fail the step with a clear
# message (the updater also limits the whole container run). Overrides are for tests only.
SDB_TIMEOUT="${SDB_TIMEOUT:-60}"
TIZEN_TIMEOUT="${TIZEN_TIMEOUT:-600}"

die() {
    echo "ERROR: $*" >&2
    exit 1
}

# run_limited <seconds> <command...>: with `timeout` (coreutils in the SDK image), without a limit if there is none.
# Returns 124 if the time is up.
run_limited() {
    local limit="$1"
    shift

    if command -v timeout >/dev/null 2>&1; then
        timeout -k 10 "$limit" "$@"
    else
        "$@"
    fi
}

# Connect to TV_IP. Sets SERIAL and NAME.
connect_tv() {
    local state

    [ -n "${TV_IP:-}" ] || die "TV_IP is not set"

    run_limited "$SDB_TIMEOUT" sdb connect "$TV_IP" >/dev/null 2>&1 || true

    # The serial is `ip:port`; don't match another TV whose IP starts the same
    read -r SERIAL state NAME <<< "$(run_limited "$SDB_TIMEOUT" sdb devices | awk -v ip="$TV_IP" '$1 == ip || index($1, ip ":") == 1 { print $1, $2, $3; exit }')" || true

    if [ -z "${SERIAL:-}" ] || [ "${state:-}" != "device" ]; then
        run_limited "$SDB_TIMEOUT" sdb devices || true
        die "Can't connect to the TV. Check Developer Mode, Host PC IP (must be this NAS) and restart the TV"
    fi
}

disconnect_tv() {
    run_limited "$SDB_TIMEOUT" sdb disconnect "$TV_IP" >/dev/null 2>&1 || true
}
