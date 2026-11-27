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
MAX_NAME_BYTES = 64  # the limit of a certificate's common name

AUTHOR_P12 = "author.p12"
AUTHOR_CRT = "author.crt"
DISTRIBUTOR_P12 = "distributor.p12"
DISTRIBUTOR_CRT = "distributor.crt"
DEVICE_PROFILE = "device-profile.xml"
PASSWORDS = "passwords.env"

# distributor.crt isn't used on the NAS, but a later run reads the TVs from it with any password
NAS_FILES = [AUTHOR_P12, DISTRIBUTOR_P12, DISTRIBUTOR_CRT, DEVICE_PROFILE, PASSWORDS]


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


def check_name(name):
    try:
        size = len(name.encode("utf-8"))
    except UnicodeEncodeError:  # undecodable bytes in the command line
        size = MAX_NAME_BYTES + 1

    if not name.strip() or size > MAX_NAME_BYTES or re.search(r"[\x00-\x1f\x7f]", name):
        raise CertificateToolError("The author name (--name) needs 1 to 64 characters without control characters "
                                   "(64 bytes in UTF-8: at most 32 Cyrillic letters)")


def check_password(password):
    if len(password) < 8 or not re.search(r"[A-Z]", password) or not re.search(r"[a-z]", password) \
            or not re.search(r"[0-9]", password):
        raise CertificateToolError("The password needs at least 8 characters with upper and lower case letters and a digit")

    if not re.match(r"^[\x21-\x7e]+$", password):
        raise CertificateToolError("Use only latin letters, digits and symbols in the password, without spaces")

    if password.endswith("="):
        raise CertificateToolError("The password must not end with '=': older NAS updaters cut it off")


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


def read_file(path):
    try:
        return path.read_bytes()
    except OSError as err:
        raise CertificateToolError("Can't read {}: {}".format(path, err))


def _create(path, data, private):
    """Create a new file; secrets are owner-only from the start (on Windows the folder's permissions apply)."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    fd = os.open(str(path), flags, 0o600 if private else 0o666)

    with open(fd, "wb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())


def _restore(replaced):
    """Undo the renames of write_files. Returns the messages for what couldn't be undone."""
    failed = []

    for target, backup in reversed(replaced):
        try:
            if backup is None:
                target.unlink(missing_ok=True)
            else:
                os.replace(str(backup), str(target))
        except OSError:
            failed.append("rename {} to {}".format(backup.name, target.name) if backup else "delete " + target.name)

    return failed


def write_files(out, files, keep_old=None):
    """Write [(name, data, private)] all or none: every file to <name>.tmp first, then rename them in order.

    If a rename fails (e.g. a file is open in another program on Windows), the files already replaced are
    put back. `keep_old` maps a name to the name its previous version is kept as.
    """
    keep_old = keep_old or {}
    tmps = [out / (name + ".tmp") for name, _, _ in files]
    replaced = []  # (target, backup of the previous file or None)

    try:
        for tmp, (name, data, private) in zip(tmps, files):
            if (out / name).is_dir():
                raise CertificateToolError("{} is a folder, not a file".format(out / name))
            tmp.unlink(missing_ok=True)  # left by an interrupted run
            _create(tmp, data, private)

        for tmp, (name, _, _) in zip(tmps, files):
            target = out / name
            backup = None
            if os.path.lexists(str(target)):
                backup = out / (name + ".previous")  # not .bak: that may be a backup of the user
                os.replace(str(target), str(backup))
            replaced.append((target, backup))
            os.replace(str(tmp), str(target))
    except OSError as err:
        failed = _restore(replaced)
        message = "Can't write the files in {}: {}.".format(out, err)
        if failed:
            message += " Some files are mixed now, fix them by hand: " + "; ".join(failed)
        else:
            message += " Nothing was changed: close the programs that use these files, check the folder's " \
                       "permissions and run the script again"
        raise CertificateToolError(message)
    except BaseException:
        _restore(replaced)
        raise
    finally:
        for tmp in tmps:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass

    for target, backup in replaced:
        if backup is None:
            continue
        try:
            if target.name in keep_old:
                os.replace(str(backup), str(out / keep_old[target.name]))
            else:
                backup.unlink()
        except OSError:
            log("Note: the previous {} is left as {}".format(target.name, backup.name))


def existing_duids(out, password):
    """DUIDs of the existing distributor certificate (distributor.crt, distributor.p12) and the files read."""
    crt, p12 = out / DISTRIBUTOR_CRT, out / DISTRIBUTOR_P12
    found, read = [], []
    crt_unreadable = p12_unreadable = False

    if crt.exists():
        cert = keys.load_cert(crt)
        crt_unreadable = cert is None
        if cert is not None:
            found += keys.device_ids(cert)
            read.append(crt.name)

    if p12.exists():
        data = read_file(p12)
        try:
            _, cert = keys.load_keystore(data, password)
        except CertificateToolError:
            p12_unreadable = True
        else:
            found += keys.device_ids(cert)
            read.append(p12.name)

    if p12_unreadable and not read:
        raise CertificateToolError(
            "{} in {} doesn't open with this password, so the TVs in it are unknown. Use its password, put the "
            "{} created with it next to it, or move it out of the folder and pass all TVs with --duid or --tv"
            .format(p12.name, out, crt.name))
    if crt_unreadable and not read:
        raise CertificateToolError(
            "{} in {} can't be read, so the TVs in it are unknown. Move it out of the folder and pass all TVs "
            "with --duid or --tv".format(crt.name, out))
    if p12_unreadable:
        log("Note: {} doesn't open with this password, the TVs are taken from {}".format(p12.name, crt.name))
    if crt_unreadable:
        log("Note: {} can't be read, the TVs are taken from {}".format(crt.name, p12.name))

    return duids.merge(found), read


def log(message):
    print(message, file=sys.stderr, flush=True)


def run(args):
    check_name(args.name)
    given = duids.merge(args.duid)

    out = Path(os.path.abspath(args.out))
    if out.exists() and not out.is_dir():
        raise CertificateToolError("--out {} is a file, not a folder".format(out))

    author_p12 = out / AUTHOR_P12
    has_author = author_p12.exists()
    keep_author = has_author and not args.new_author
    has_distributor = (out / DISTRIBUTOR_CRT).exists() or (out / DISTRIBUTOR_P12).exists()

    if not given and not args.tv and not has_distributor:
        raise CertificateToolError("No TV given: use --tv IP (Host PC IP = this computer) or --duid DUID")

    if not has_author:
        log("No {} in {}: a NEW author certificate is created there.".format(AUTHOR_P12, out))
        log("  Jellyfin installed on the TVs with another author certificate must then be reinstalled once "
            "(updater --reinstall on the NAS).")
        log("  To add a TV to an existing certificate instead, stop (Ctrl+C) and give its folder with --out.")
    elif args.new_author:
        log("Replacing the author certificate {} (the old one is kept as {}.old): the app on the TVs must then "
            "be reinstalled once (updater --reinstall on the NAS).".format(author_p12, AUTHOR_P12))

    if has_author and not has_distributor:
        log("WARNING: No {} or {} in {}: the TVs of the existing certificate are unknown. Only the TVs given now "
            "go into the new distributor certificate: pass all of them with --duid or --tv.".format(
                DISTRIBUTOR_CRT, DISTRIBUTOR_P12, out))

    try:
        out.mkdir(parents=True, exist_ok=True)
    except OSError as err:
        raise CertificateToolError("Can't create the folder {}: {}".format(out, err))

    # The password first: it opens the existing distributor.p12, whose TVs are kept
    password = ask_password(existing=keep_author)
    author_ca = keys.load_ca(keys.AUTHOR_CA)
    distributor_ca = keys.load_ca(keys.DISTRIBUTOR_CA)

    if keep_author:
        _, author_cert = keys.load_keystore(read_file(author_p12), password)
        if keys.expired(author_cert):
            raise CertificateToolError("The author certificate expired on {:%Y-%m-%d}: run with --new-author "
                                       "(then reinstall the app on the TVs)".format(keys.expires(author_cert)))
        log("Keeping the author certificate {} (valid until {:%Y-%m-%d})".format(author_p12, keys.expires(author_cert)))

    # DUIDs: those of the existing distributor certificate, given, and read from TVs
    existing, sources = existing_duids(out, password)
    if sources:
        log("TVs in the existing {}: {}".format(" and ".join(sources), ", ".join(existing) or "none"))

    found = []
    for host in args.tv:
        log("Reading the DUID of TV {}".format(host))
        found.append(sdb.read_duid(host))
        log("  {}".format(found[-1]))

    duid_list = duids.merge(existing, given, found)
    if not duid_list:
        raise CertificateToolError("No TV given: use --tv IP (Host PC IP = this computer) or --duid DUID")

    log("TVs in the distributor certificate: {}".format(", ".join(duid_list)))

    author_key = None if keep_author else keys.new_key()
    author_csr = None if keep_author else keys.author_request(author_key, args.name)
    distributor_key = keys.new_key()
    distributor_csr = keys.distributor_request(distributor_key, duid_list)

    log("Log in to your Samsung Account in the browser (waiting up to {} min).".format(login.TIMEOUT // 60))
    token = login.login(open_browser=not args.no_browser,
                        show_url=lambda url: log("If the browser didn't open, visit:\n  {}".format(url)))
    log("Logged in as {}".format(token.email or token.user_id))

    if not keep_author:
        log("Requesting the author certificate")
        author_cert = keys.check_issued(issuer.request_author(token, author_csr, args.insecure),
                                        author_key, author_ca, "author")

    log("Requesting the distributor certificate")
    profile, distributor_pem = issuer.request_distributor(token, distributor_csr, args.insecure)
    distributor_cert = keys.check_issued(distributor_pem, distributor_key, distributor_ca, "distributor")

    missing = keys.missing_devices(distributor_cert, duid_list)
    if missing:
        raise CertificateToolError("The distributor certificate from Samsung lacks the TVs {}: nothing was written. "
                                   "Check these DUIDs and try again".format(", ".join(missing)))

    # Everything is issued: build all files, then write them together
    files = []
    if not keep_author:
        files += [(AUTHOR_P12, keys.keystore("author", author_key, author_cert, author_ca, password), True),
                  (AUTHOR_CRT, keys.cert_pem(author_cert).encode(), False)]
    files += [(DISTRIBUTOR_P12, keys.keystore("distributor", distributor_key, distributor_cert, distributor_ca,
                                              password), True),
              (DISTRIBUTOR_CRT, keys.cert_pem(distributor_cert).encode(), False),
              (DEVICE_PROFILE, profile.encode(), False),
              (PASSWORDS, "CERT_PASSWORD={}\n".format(password).encode(), True)]  # last: it must match the keystores
    write_files(out, files, keep_old={AUTHOR_P12: AUTHOR_P12 + ".old"})

    log("")
    log("Done: {}".format(out))
    for name, _, _ in files:
        log("  {}".format(name))
    log("Valid until: author {:%Y-%m-%d}, distributor {:%Y-%m-%d}".format(
        keys.expires(author_cert), keys.expires(distributor_cert)))
    log("TVs: {}".format(", ".join(keys.device_ids(distributor_cert))))
    log("Copy {} to the certs directory on the NAS.".format(", ".join(NAS_FILES)))
    log("Keep this folder: to add a TV later, run the script with it (--out).")
    if not keep_author:
        log("New author certificate: if Jellyfin is on the TVs with another certificate, "
            "run updater --reinstall once.")


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)

    try:
        run(args)
    except CertificateToolError as err:
        log("ERROR: {}".format(err))
        return 1
    except OSError as err:  # not expected: the file operations above have their own messages
        log("ERROR: {}".format(err))
        return 1
    except KeyboardInterrupt:
        log("Cancelled")
        return 130

    return 0
