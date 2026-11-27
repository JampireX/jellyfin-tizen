"""Command line: create or extend a Samsung certificate for Jellyfin Tizen."""

import argparse
import getpass
import os
import re
import sys
from pathlib import Path

from . import CertificateToolError
from . import duid as duids
from . import issuer, keys, login, sdb

DEFAULT_OUT = "jellyfin-tizen-certs"
PASSWORD_ENV = "TIZEN_CERT_PASSWORD"

AUTHOR_P12 = "author.p12"
AUTHOR_CRT = "author.crt"
DISTRIBUTOR_P12 = "distributor.p12"
DISTRIBUTOR_CRT = "distributor.crt"
DEVICE_PROFILE = "device-profile.xml"
PASSWORDS = "passwords.env"


def parse_args(argv):
    parser = argparse.ArgumentParser(
        prog="samsung-certificate.py",
        description="Create a Samsung certificate (author + distributor) for installing Jellyfin on Samsung TVs. "
                    "Requires a Samsung Account. Run it again with another TV to add it: the DUIDs of the "
                    "existing distributor certificate and the author certificate are kept.")
    parser.add_argument("--tv", action="append", default=[], metavar="IP",
                        help="read the DUID from this TV over sdb; Host PC IP on the TV must be this computer (repeatable)")
    parser.add_argument("--duid", action="append", default=[], help="DUID of a TV (repeatable)")
    parser.add_argument("--out", default=DEFAULT_OUT, help="output directory (default: %(default)s)")
    parser.add_argument("--name", default="Jellyfin", help="author name in the certificate (default: %(default)s)")
    parser.add_argument("--new-author", action="store_true",
                        help="replace the existing author certificate (the app must then be reinstalled on the TVs)")
    parser.add_argument("--no-browser", action="store_true", help="don't open the browser, only print the login URL")
    parser.add_argument("--insecure", action="store_true", help="don't verify the TLS certificate of Samsung's service")
    return parser.parse_args(argv)


def check_password(password):
    if len(password) < 8 or not re.search(r"[A-Z]", password) or not re.search(r"[a-z]", password) \
            or not re.search(r"[0-9]", password):
        raise CertificateToolError("The password needs at least 8 characters with upper and lower case letters and a digit")

    if not re.match(r"^[\x21-\x7e]+$", password):
        raise CertificateToolError("Use only latin letters, digits and symbols in the password, without spaces")


def ask_password(existing):
    password = os.environ.get(PASSWORD_ENV)

    if password is None:
        if not sys.stdin.isatty():
            raise CertificateToolError("Set the password in the {} environment variable".format(PASSWORD_ENV))
        prompt = "Password of the existing certificate: " if existing else "New certificate password: "
        password = getpass.getpass(prompt)
        if not existing and getpass.getpass("Repeat the password: ") != password:
            raise CertificateToolError("The passwords don't match")

    if not existing:
        check_password(password)

    return password


def write_file(path, data, private=False):
    """Write a file atomically (owner-only for secrets)."""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data if isinstance(data, bytes) else data.encode())
    if private:
        os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def log(message):
    print(message, file=sys.stderr, flush=True)


def run(args):
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    author_p12 = out / AUTHOR_P12
    keep_author = author_p12.exists() and not args.new_author

    # DUIDs: given, read from TVs, and those of the existing distributor certificate
    found = []
    for host in args.tv:
        log("Reading the DUID of TV {}".format(host))
        found.append(sdb.read_duid(host))
        log("  {}".format(found[-1]))

    distributor_crt = out / DISTRIBUTOR_CRT
    existing = keys.device_ids(keys.load_cert(distributor_crt)) if distributor_crt.exists() else []

    duid_list = duids.merge(existing, args.duid, found)
    if not duid_list:
        raise CertificateToolError("No TV given: use --tv IP (Host PC IP = this computer) or --duid DUID")

    password = ask_password(existing=keep_author)
    author_ca = keys.load_ca(keys.AUTHOR_CA)
    distributor_ca = keys.load_ca(keys.DISTRIBUTOR_CA)

    if keep_author:
        _, author_cert = keys.load_keystore(author_p12.read_bytes(), password)
        if keys.expired(author_cert):
            raise CertificateToolError("The author certificate expired on {:%Y-%m-%d}: run with --new-author "
                                       "(then reinstall the app on the TVs)".format(keys.expires(author_cert)))
        log("Keeping the author certificate {} (valid until {:%Y-%m-%d})".format(author_p12, keys.expires(author_cert)))

    log("TVs in the distributor certificate: {}".format(", ".join(duid_list)))

    author_key = None if keep_author else keys.new_key()
    author_csr = None if keep_author else keys.author_request(author_key, args.name)
    distributor_key = keys.new_key()
    distributor_csr = keys.distributor_request(distributor_key, duid_list)

    log("Log in to your Samsung Account in the browser (waiting up to {} min).".format(login.TIMEOUT // 60))
    token = login.login(open_browser=not args.no_browser,
                        show_url=lambda url: log("If the browser didn't open, visit:\n  {}".format(url)))
    log("Logged in as {}".format(token.email or token.user_id))

    files = []

    if not keep_author:
        log("Requesting the author certificate")
        author_cert = keys.check_issued(issuer.request_author(token, author_csr, args.insecure),
                                        author_key, author_ca, "author")

    log("Requesting the distributor certificate")
    profile, distributor_pem = issuer.request_distributor(token, distributor_csr, args.insecure)
    distributor_cert = keys.check_issued(distributor_pem, distributor_key, distributor_ca, "distributor")

    # Write only after everything is issued
    if not keep_author:
        if author_p12.exists():
            os.replace(author_p12, out / (AUTHOR_P12 + ".old"))
        write_file(author_p12, keys.keystore("author", author_key, author_cert, author_ca, password), private=True)
        write_file(out / AUTHOR_CRT, keys.cert_pem(author_cert))
        files += [AUTHOR_P12, AUTHOR_CRT]

    write_file(out / DISTRIBUTOR_P12,
               keys.keystore("distributor", distributor_key, distributor_cert, distributor_ca, password), private=True)
    write_file(distributor_crt, keys.cert_pem(distributor_cert))
    write_file(out / DEVICE_PROFILE, profile)
    write_file(out / PASSWORDS, "CERT_PASSWORD={}\n".format(password), private=True)
    files += [DISTRIBUTOR_P12, DISTRIBUTOR_CRT, DEVICE_PROFILE, PASSWORDS]

    log("")
    log("Done: {}".format(out.resolve()))
    for name in files:
        log("  {}".format(name))
    log("Valid until: author {:%Y-%m-%d}, distributor {:%Y-%m-%d}".format(
        keys.expires(author_cert), keys.expires(distributor_cert)))
    log("TVs: {}".format(", ".join(keys.device_ids(distributor_cert))))
    log("Copy author.p12, distributor.p12, device-profile.xml and passwords.env to the certs directory on the NAS.")


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)

    try:
        run(args)
    except CertificateToolError as err:
        log("ERROR: {}".format(err))
        return 1
    except KeyboardInterrupt:
        log("Cancelled")
        return 130

    return 0
