#!/bin/bash
#
# Runs inside the Tizen SDK container: prints the DUID of the TV (for the Samsung distributor certificate).
# The command is chosen from the TV's capabilities, like Samsung's Certificate Manager does.
#
# Environment:
#   TV_IP   TV address

set -euo pipefail

# shellcheck source=connect.sh
. "$(dirname "${BASH_SOURCE[0]}")/connect.sh"

connect_tv

CAPABILITY="$(run_limited "$SDB_TIMEOUT" sdb -s "$SERIAL" capability 2>/dev/null | tr -d '\r' || true)"
secure="$(sed -n 's/^[[:space:]]*secure_protocol[[:space:]]*[:=][[:space:]]*//p' <<< "$CAPABILITY" | head -1)"
version="$(sed -n 's/^[[:space:]]*product_version[[:space:]]*[:=][[:space:]]*//p' <<< "$CAPABILITY" | head -1)"

if [[ ! "${secure,,}" =~ ^(true|yes|1|enabled)$ ]]; then
    COMMAND="/opt/etc/duid-gadget 2.0 2> /dev/null"
elif [ "$version" = "1.0" ]; then
    COMMAND="0 getduidgadget"
else
    COMMAND="0 getduid"
fi

OUTPUT="$(run_limited "$SDB_TIMEOUT" sdb -s "$SERIAL" shell "$COMMAND" 2>/dev/null | tr -d '\r' || true)"
disconnect_tv

# A `duid: <value>` line, or the first non-empty line
DUID="$(sed -n 's/^[[:space:]]*[Dd][Uu][Ii][Dd][[:space:]]*[:=][[:space:]]*//p' <<< "$OUTPUT" | head -1)"
[ -n "$DUID" ] || DUID="$(grep -m1 -v '^[[:space:]]*$' <<< "$OUTPUT" || true)"
# Trim the line and the quotes around it (spaces inside mean it's not a DUID)
DUID="$(sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e "s/^[\"']//" -e "s/[\"']\$//" <<< "$DUID" | tr '[:lower:]' '[:upper:]')"

# A plausible DUID, not a one-word message of sdb or the TV (e.g. `closed`): long enough, with a digit
if [[ ! "$DUID" =~ ^[A-Z0-9#.:=-]+$ ]] || [ ${#DUID} -lt 10 ] || [[ ! "$DUID" =~ [0-9] ]]; then
    die "Can't read the DUID of the TV ($COMMAND printed: ${OUTPUT:-nothing})"
fi

echo "$DUID"
