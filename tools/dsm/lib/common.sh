#!/bin/bash
# Common helpers: logging, errors, validation, parsing.

# Docker lives in /usr/local/bin on DSM, which is not in PATH of Task Scheduler
export PATH="$PATH:/usr/local/bin:/usr/syno/bin"
export LC_ALL=C

# Append a timestamped line to $LOG (or stdout if $LOG is not set)
log() {
    if [ -n "${LOG:-}" ]; then
        echo "[$(date '+%F %T')] $*" >> "$LOG"
    else
        echo "[$(date '+%F %T')] $*"
    fi
}

die() {
    echo "ERROR: $*" >&2
    exit 1
}

is_ipv4() {
    [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]
}

is_number() {
    [[ "$1" =~ ^[0-9]+$ ]]
}

require_root() {
    # The override is for tests only
    [ "$(id -u)" -eq 0 ] || [ "${JELLYFIN_TIZEN_ALLOW_NON_ROOT:-0}" = 1 ] || die "Run as root (Task Scheduler user: root)"
}

# Value of a string field from JSON on stdin (first match, no nesting awareness)
json_value() {
    grep -o "\"$1\" *: *\"[^\"]*\"" | head -1 | cut -d'"' -f4
}

# Value of KEY from a KEY=VALUE file
env_value() {
    sed -n "s/^$1=//p" "$2" | head -1
}

# IPv4 addresses of this host
get_local_ips() {
    if command -v ip >/dev/null; then
        ip -4 -o addr show | awk '{ split($4, a, "/"); print a[1] }'
    elif command -v ifconfig >/dev/null; then
        ifconfig | sed -n 's/.*inet addr:\([0-9.]*\).*/\1/p; s/.*inet \([0-9.]*\) .*/\1/p'
    else
        awk '/32 host/ { print ip } { ip = $2 }' /proc/net/fib_trie 2>/dev/null | sort -u
    fi
}
