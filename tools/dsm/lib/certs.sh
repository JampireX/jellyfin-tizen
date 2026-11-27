#!/bin/bash
# Signing certificate: <certs>/author.p12, distributor.p12, optional device-profile.xml and passwords.env.

# Validate CERTS_DIR and load passwords.
# Sets USE_CUSTOM_CERT, AUTHOR_PASSWORD, DISTRIBUTOR_PASSWORD. Returns 1 and sets CERTS_ERROR on error.
load_certs() {
    USE_CUSTOM_CERT=0
    CERTS_ERROR=""

    if [ -z "$CERTS_DIR" ]; then
        export USE_CUSTOM_CERT AUTHOR_PASSWORD="" DISTRIBUTOR_PASSWORD=""
        return 0
    fi

    if [ ! -f "$CERTS_DIR/author.p12" ] || [ ! -f "$CERTS_DIR/distributor.p12" ]; then
        CERTS_ERROR="author.p12 or distributor.p12 not found in $CERTS_DIR"
        return 1
    fi

    local line key value author="${AUTHOR_PASSWORD:-}" distributor="${DISTRIBUTOR_PASSWORD:-}" common="${CERT_PASSWORD:-}"

    if [ -f "$CERTS_DIR/passwords.env" ]; then
        # Parse KEY=VALUE lines instead of sourcing the file; the environment takes precedence.
        # Not `IFS='=' read key value`: it drops a trailing `=` of the value (`Passw0rd=` -> `Passw0rd`).
        while IFS= read -r line || [ -n "$line" ]; do
            line="${line%$'\r'}"
            [[ "$line" == *=* ]] || continue
            key="${line%%=*}"
            value="${line#*=}"
            case "$key" in
                AUTHOR_PASSWORD) author="${author:-$value}" ;;
                DISTRIBUTOR_PASSWORD) distributor="${distributor:-$value}" ;;
                CERT_PASSWORD) common="${common:-$value}" ;;
            esac
        done < "$CERTS_DIR/passwords.env"
    fi

    AUTHOR_PASSWORD="${author:-$common}"
    DISTRIBUTOR_PASSWORD="${distributor:-${common:-$AUTHOR_PASSWORD}}"

    if [ -z "$AUTHOR_PASSWORD" ]; then
        CERTS_ERROR="Certificate password is not set (AUTHOR_PASSWORD / CERT_PASSWORD in $CERTS_DIR/passwords.env)"
        return 1
    fi

    USE_CUSTOM_CERT=1
    export USE_CUSTOM_CERT AUTHOR_PASSWORD DISTRIBUTOR_PASSWORD
}
