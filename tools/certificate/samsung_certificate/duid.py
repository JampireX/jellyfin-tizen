"""DUIDs: the device ids a distributor certificate is bound to."""

import re

from . import CertificateToolError

MAX_DUIDS = 50
_DUID_RE = re.compile(r"^[A-Za-z0-9#.\-:=]+$")
_KEY_VALUE_RE = re.compile(r"^\s*duid\s*[:=]\s*(.+?)\s*$", re.IGNORECASE)


def normalize(duid):
    """Normalize a DUID like Samsung's Certificate Manager (trimmed, upper case) or raise."""
    value = (duid or "").strip().strip("\"'").upper()

    if not value or not _DUID_RE.match(value):
        raise CertificateToolError("Invalid DUID: {!r}".format(duid))

    return value


def merge(*lists):
    """Merge DUID lists, keeping the order and dropping duplicates."""
    result = []

    for duids in lists:
        for duid in duids:
            value = normalize(duid)
            if value not in result:
                result.append(value)

    if len(result) > MAX_DUIDS:
        raise CertificateToolError("Too many DUIDs: {} (at most {})".format(len(result), MAX_DUIDS))

    return result


def from_output(output):
    """Extract a DUID from the output of the TV's DUID command (as Samsung's tool does)."""
    lines = [line.strip() for line in (output or "").splitlines() if line.strip()]

    for line in lines:
        match = _KEY_VALUE_RE.match(line)
        if match:
            return normalize(match.group(1))

    if lines:
        return normalize(lines[0])

    raise CertificateToolError("The TV printed no DUID")


def parse_capability(text):
    """Parse `key:value` lines of the sdb `capability` service."""
    result = {}

    for line in (text or "").splitlines():
        match = re.match(r"^\s*([A-Za-z_]+)\s*[:=]\s*(.*?)\s*$", line)
        if match:
            result[match.group(1).lower()] = match.group(2)

    return result


def command_for(capability):
    """The shell command that prints the DUID, chosen like Samsung's tool does."""
    secure = re.match(r"^(true|yes|1|enabled)$", capability.get("secure_protocol", ""), re.IGNORECASE)

    if not secure:
        return "/opt/etc/duid-gadget 2.0 2> /dev/null"

    if capability.get("product_version") == "1.0":
        return "0 getduidgadget"

    return "0 getduid"
