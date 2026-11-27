#!/bin/bash
# Samsung TV checks via its REST API (port 8001).

TV_API_PORT="${JELLYFIN_TIZEN_TV_API_PORT:-8001}" # the override is for tests only

# Check whether the TV `ip` is ready for installing `app_id`.
# Returns 0 if ready. Otherwise returns 1 and sets TV_STATUS to the reason.
tv_ready() {
    local ip="$1" app_id="$2" info power dev_mode dev_ip local_ips app

    TV_STATUS=""

    if ! info="$(curl -fsS --max-time 3 "http://$ip:$TV_API_PORT/api/v2/" 2>/dev/null)"; then
        TV_STATUS="off or unreachable"
        return 1
    fi

    # Newer TVs answer in network standby too, with "PowerState": "standby" (older ones have no such field)
    power="$(json_value PowerState <<< "$info")"

    if [ -n "$power" ] && [ "${power,,}" != on ]; then
        TV_STATUS="in standby"
        return 1
    fi

    dev_mode="$(json_value developerMode <<< "$info")"
    dev_ip="$(json_value developerIP <<< "$info")"

    if [ "$dev_mode" = "0" ]; then
        TV_STATUS="Developer Mode is off (Apps -> 12345)"
        return 1
    fi

    local_ips="$(get_local_ips)"

    if [ -n "$dev_ip" ] && ! grep -qxF "$dev_ip" <<< "$local_ips"; then
        TV_STATUS="Host PC IP is $dev_ip, not this NAS. Fix it on the TV (Apps -> 12345) and restart the TV"
        return 1
    fi

    if [ "${INSTALL_WHEN_VISIBLE:-0}" != 1 ] && [ -n "$app_id" ]; then
        # Best effort: the TV may not report the state of sideloaded apps
        app="$(curl -fsS --max-time 3 "http://$ip:$TV_API_PORT/api/v2/applications/$app_id" 2>/dev/null || true)"

        if grep -q '"visible" *: *true' <<< "$app"; then
            TV_STATUS="Jellyfin is on the screen"
            return 1
        fi
    fi

    return 0
}
