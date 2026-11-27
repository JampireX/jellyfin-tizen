#!/bin/bash
# Night updates: a TV that is off gets a Wake-on-LAN packet within the hours of --wake, the update is installed, then
# the TV is turned off again with the power key of Samsung's remote control API (wss://<TV>:8002, the token of
# --pair-tv). A TV the updater can't turn off again is never woken.
#
# On the TV: Settings -> General -> Network -> Expert Settings -> Power On with Mobile (Wake-on-LAN) on.
# Tools: socat (the magic packet) and websocat (the remote control API), both in the Docker image.

WAKE_WAIT="${JELLYFIN_TIZEN_WAKE_WAIT:-180}"     # seconds for the TV to come up after the packet
WAKE_POLL="${JELLYFIN_TIZEN_WAKE_POLL:-5}"       # seconds between the checks
WAKE_SETTLE="${JELLYFIN_TIZEN_WAKE_SETTLE:-20}"  # seconds after it's up, for Developer Mode (sdb) to start
POWER_OFF_WAIT="${JELLYFIN_TIZEN_POWER_OFF_WAIT:-30}"
REMOTE_PORT="${JELLYFIN_TIZEN_REMOTE_PORT:-8002}"
ARP_FILE="${JELLYFIN_TIZEN_ARP_FILE:-/proc/net/arp}" # the overrides are for tests only
REMOTE_NAME="Jellyfin Tizen updater"

WOKEN=()       # TVs woken by this run: turned off again at the end
TV_MACS=()     # `IP=MAC` of --tv-mac

# A short command in the foreground with a time limit (unlike run_limited it keeps the standard input of a pipe:
# a command started with & gets /dev/null)
limited() {
    local limit="$1"
    shift

    if command -v timeout >/dev/null 2>&1; then
        timeout "$limit" "$@"
    else
        "$@"
    fi
}

# Whether the current hour is within `from-to` (e.g. 3-5: from 03:00 to 04:59; 23-2 wraps around midnight)
in_wake_window() {
    local spec="$1" from to hour
    [[ "$spec" =~ ^([0-9]{1,2})-([0-9]{1,2})$ ]] || return 1
    from=$((10#${BASH_REMATCH[1]}))
    to=$((10#${BASH_REMATCH[2]}))
    hour=$((10#$(date +%H)))

    if [ "$from" -le "$to" ]; then
        [ "$hour" -ge "$from" ] && [ "$hour" -lt "$to" ]
    else
        [ "$hour" -ge "$from" ] || [ "$hour" -lt "$to" ]
    fi
}

valid_wake_hours() {
    [[ "$1" =~ ^([0-9]{1,2})-([0-9]{1,2})$ ]] && [ $((10#${BASH_REMATCH[1]})) -le 24 ] \
        && [ $((10#${BASH_REMATCH[2]})) -le 24 ] && [ "${BASH_REMATCH[1]}" != "${BASH_REMATCH[2]}" ]
}

normalize_mac() {
    local mac="${1,,}"
    mac="${mac//-/:}"
    [[ "$mac" =~ ^([0-9a-f]{2}:){5}[0-9a-f]{2}$ ]] && [ "$mac" != 00:00:00:00:00:00 ] && echo "$mac"
}

# Remember the MAC address of a TV that answers (from the ARP table of this host): it's needed when the TV is off
learn_mac() {
    local ip="$1" mac=""

    if command -v ip >/dev/null 2>&1; then
        mac="$(ip neigh show "$ip" 2>/dev/null | sed -n 's/.* lladdr \([0-9a-fA-F:]*\).*/\1/p' | head -1)"
    fi
    [ -n "$mac" ] || mac="$(awk -v ip="$ip" '$1 == ip { print $4; exit }' "$ARP_FILE" 2>/dev/null)"

    mac="$(normalize_mac "$mac")" || return 0
    [ "$(cat "$STATE_DIR/tv-$ip.mac" 2>/dev/null)" = "$mac" ] || echo "$mac" > "$STATE_DIR/tv-$ip.mac"
}

# The MAC address of a TV: --tv-mac, or the one learnt while it was on
tv_mac() {
    local entry
    for entry in "${TV_MACS[@]}"; do
        [ "${entry%%=*}" != "$1" ] || { echo "${entry#*=}"; return 0; }
    done
    cat "$STATE_DIR/tv-$1.mac" 2>/dev/null
}

tv_token() {
    cat "$STATE_DIR/tv-$1.token" 2>/dev/null
}

# Why the TV `ip` can't be woken (empty if it can): tools, MAC address, pairing
wake_blocker() {
    command -v socat >/dev/null 2>&1 && command -v websocat >/dev/null 2>&1 \
        || { echo "Wake-on-LAN needs socat and websocat (in the Docker image of the updater)"; return; }
    [ -n "$(tv_mac "$1")" ] || { echo "its MAC address is unknown: turn the TV on once while the updater runs, or set TV_MAC"; return; }
    [ -n "$(tv_token "$1")" ] || { echo "the updater can't turn it off again: run 'updater --pair-tv' while the TV is on and allow it on the TV"; return; }
}

# Send the magic packet (6 x FF, 16 x the MAC address) to the broadcast of the TV's /24 network and to 255.255.255.255
send_wol() {
    local ip="$1" mac hex packet="" i address
    mac="$(tv_mac "$ip")"
    hex="${mac//:/}"

    for ((i = 0; i < 6; i++)); do packet+='\xff'; done
    for ((i = 0; i < 16; i++)); do packet+="$(sed 's/../\\x&/g' <<< "$hex")"; done

    for address in "${ip%.*}.255" 255.255.255.255; do
        # shellcheck disable=SC2059 # the packet is the format: \x escapes
        printf "$packet" | limited 10 socat -u - "UDP-DATAGRAM:$address:9,broadcast" >/dev/null 2>&1 || true
    done
}

remote_url() {
    local name
    name="$(printf '%s' "$REMOTE_NAME" | base64 | tr -d '\n')"
    echo "wss://$1:$REMOTE_PORT/api/v2/channels/samsung.remote.control?name=$name${2:+&token=$2}"
}

# Pair with the remote control API of the TV `ip` (the TV asks to allow the updater): saves the token
pair_tv() {
    local ip="$1" answer token mac

    # The TV answers ms.channel.connect with a token once it's allowed (it asks on the screen), or
    # ms.channel.unauthorized if denied. One message is enough: -n keeps the connection open without input,
    # --max-messages-rev 1 ends it after the answer.
    answer="$(limited 65 websocat -k -t -n --max-messages-rev 1 "$(remote_url "$ip" "$(tv_token "$ip")")" < /dev/null 2>/dev/null \
        | grep -m1 -E 'ms\.channel\.(connect|unauthorized|timeOut)')"
    token="$(json_value token <<< "$answer")"

    if [ -z "$token" ] && [[ "$answer" =~ \"token\"\ *:\ *([0-9]+) ]]; then
        token="${BASH_REMATCH[1]}"
    fi

    if [ -z "$token" ]; then
        case "$answer" in
            *unauthorized*) echo "TV $ip refused the updater: allow it on the TV (or in Settings -> General -> External Device Manager -> Device Connection Manager)" ;;
            *connect*) echo "TV $ip accepted the connection but gave no token (an old TV?): it can't be turned off by the updater" ;;
            *) echo "No answer from TV $ip on port $REMOTE_PORT: is it on?" ;;
        esac
        return 1
    fi

    (umask 077 && printf '%s\n' "$token" > "$STATE_DIR/tv-$ip.token")
    learn_mac "$ip"
    mac="$(tv_mac "$ip")"
    echo "TV $ip paired: it can be woken for updates and turned off again${mac:+ (MAC $mac)}"
    [ -n "$mac" ] || echo "Its MAC address is still unknown: set TV_MAC=$ip=<MAC> (Settings -> Support -> About This TV)"
}

# Whether the TV `ip` is off or in standby (its API doesn't answer, or answers with another PowerState than on)
tv_is_off() {
    local info power
    info="$(curl -fsS --max-time 3 "http://$1:$TV_API_PORT/api/v2/" 2>/dev/null)" || return 0
    power="$(json_value PowerState <<< "$info")"
    [ -n "$power" ] && [ "${power,,}" != on ]
}

# Wake the TV `ip` and wait until it's ready for the installation (returns 1 if it doesn't come up)
wake_tv() {
    local ip="$1" app_id="$2" waited=0

    log "TV $ip: off, waking it up for the update (Wake-on-LAN to $(tv_mac "$ip"))"
    echo "$BUILD_ID $(date +%F)" > "$STATE_DIR/tv-$ip.woken"
    send_wol "$ip"

    while [ "$waited" -lt "$WAKE_WAIT" ]; do
        sleep "$WAKE_POLL"
        waited=$((waited + WAKE_POLL))

        # Woken at night: install even if the TV opened Jellyfin by itself (Autorun Last App)
        if INSTALL_WHEN_VISIBLE=1 tv_ready "$ip" "$app_id"; then
            WOKEN+=("$ip")
            sleep "$WAKE_SETTLE"
            return 0
        fi

        # Another packet: the first one may come before the network card of the TV listens
        [ $((waited % 30)) -ne 0 ] || send_wol "$ip"
    done

    # It may have woken without becoming ready (e.g. Developer Mode off): don't leave it on
    tv_is_off "$ip" || WOKEN+=("$ip")
    return 1
}

# Whether the TV `ip` was woken by this run (the "Jellyfin on the screen" check doesn't apply then)
was_woken() {
    local woken
    for woken in "${WOKEN[@]}"; do
        [ "$woken" != "$1" ] || return 0
    done
    return 1
}

# Whether the TV `ip` was already woken for this build tonight (one try per build and night)
woken_tonight() {
    [ "$(cat "$STATE_DIR/tv-$1.woken" 2>/dev/null)" = "$BUILD_ID $(date +%F)" ]
}

# Press the power key of the remote control: the TV goes to standby. Returns 1 if it's still on afterwards.
power_off() {
    local ip="$1" token key answer waited=0
    token="$(tv_token "$ip")"
    key='{"method":"ms.remote.control","params":{"Cmd":"Click","DataOfCmd":"KEY_POWER","Option":"false","TypeOfRemote":"SendRemoteKey"}}'

    [ -n "$token" ] || return 1

    answer="$( (sleep 2; printf '%s\n' "$key"; sleep 3) | limited 15 websocat -k -t "$(remote_url "$ip" "$token")" 2>/dev/null)"

    if grep -q 'ms.channel.unauthorized' <<< "$answer"; then
        log "TV $ip: the remote control token was refused: run 'updater --pair-tv' again"
        return 1
    fi

    while [ "$waited" -lt "$POWER_OFF_WAIT" ]; do
        tv_is_off "$ip" && return 0
        sleep "$WAKE_POLL"
        waited=$((waited + WAKE_POLL))
    done

    tv_is_off "$ip"
}

# Turn off the TVs woken by this run (on exit, whatever happened)
power_off_woken() {
    local ip

    for ip in "${WOKEN[@]}"; do
        if power_off "$ip"; then
            log "TV $ip: turned off again after the update"
        else
            log "ERROR: TV $ip was woken for the update and couldn't be turned off"
            notify err "TV $ip was woken for the update and couldn't be turned off"
        fi
    done

    WOKEN=()
}
