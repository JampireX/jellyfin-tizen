"""Requests to Samsung's certificate service (multipart/form-data, the request as a file part `csr`)."""

import http.client
import json
import os
import re
import secrets
import ssl
import sys
import urllib.error
import urllib.request

from . import CertificateToolError

# Override is for tests only
BASE_URL = os.environ.get("JELLYFIN_TIZEN_SAMSUNG_CA_URL", "https://svdca.samsungqbe.com")
AUTHOR_PATH = "/apis/v3/authors"
DISTRIBUTOR_V1_PATH = "/apis/v1/distributors"
DISTRIBUTOR_V3_PATH = "/apis/v3/distributors"
TIMEOUT = 60


def multipart(fields, file_field, file_name, content):
    """Encode a multipart/form-data body. Returns (body, content type)."""
    boundary = "----jellyfin-tizen-" + secrets.token_hex(12)
    parts = []

    for name, value in fields:
        parts.append('--{}\r\nContent-Disposition: form-data; name="{}"\r\n\r\n{}\r\n'.format(boundary, name, value).encode())

    parts.append(('--{}\r\nContent-Disposition: form-data; name="{}"; filename="{}"\r\n'
                  'Content-Type: application/octet-stream\r\n\r\n').format(boundary, file_field, file_name).encode())
    parts.append(content.encode() + b"\r\n")
    parts.append("--{}--\r\n".format(boundary).encode())

    return b"".join(parts), "multipart/form-data; boundary=" + boundary


def tls_context(insecure=False):
    """None (urllib's default: the system's CA certificates), or with certifi installed, those plus its bundle."""
    if insecure:
        return ssl._create_unverified_context()  # noqa: S323 (opt-in, like Samsung's tool)

    try:
        import certifi  # python.org Python on macOS has no CA certificates without "Install Certificates.command"
        context = ssl.create_default_context()
        context.load_verify_locations(certifi.where())
    except (ImportError, AttributeError, OSError, ssl.SSLError):
        return None

    # What http.client sets on its own default context
    context.set_alpn_protocols(["http/1.1"])
    if getattr(context, "post_handshake_auth", None) is not None:
        context.post_handshake_auth = True

    return context


def tls_hint(reason):
    """What to do about a TLS error, --insecure last: it sends the login token over unverified TLS."""
    insecure = "Only as a last resort: --insecure (the login token is then sent without checking the server)."

    if isinstance(reason, ssl.SSLCertVerificationError):
        return ("\nThe certificate of Samsung's service can't be verified. Likely causes:\n"
                "- this Python has no CA certificates: with Python from python.org on macOS run "
                "'Install Certificates.command' (in Applications -> Python 3.x), or install certifi:\n"
                "    \"{}\" -m pip install certifi\n"
                "- an antivirus or a proxy intercepts TLS: turn off its HTTPS scanning or use another network.\n"
                "{}").format(sys.executable, insecure)

    return ("\nAn antivirus or a proxy may intercept TLS: turn off its HTTPS scanning or use another network. "
            + insecure)


def error_detail(text):
    """The message of an error answer: JSON like {"error": {"code": ..., "message": ...}}, or the text."""
    text = (text or "").strip()

    try:
        data = json.loads(text)
    except ValueError:
        return text[:300]

    error = data.get("error", data) if isinstance(data, dict) else data

    if isinstance(error, dict):
        parts = [str(error[key]) for key in ("code", "message", "description", "detail") if error.get(key)]
        if parts:
            return ": ".join(parts)[:300]
    elif isinstance(error, str) and error:
        return error[:300]

    return text[:300]


def _read_error(err):
    try:
        return error_detail(err.read().decode("utf-8", "replace"))
    except (OSError, http.client.HTTPException):
        return ""


def post(path, fields, csr, csr_name, insecure=False):
    body, content_type = multipart(fields, "csr", csr_name, csr)
    url = BASE_URL.rstrip("/") + path
    request = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": content_type})

    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT, context=tls_context(insecure)) as response:
            data = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        detail = _read_error(err)
        if err.code == 401:
            raise CertificateToolError("Samsung didn't accept the login (HTTP 401{}): run the script again and log in"
                                       .format(": " + detail if detail else ""))
        if err.code == 403:
            raise CertificateToolError("Samsung refused the request (HTTP 403): too many requests, try again later")
        raise CertificateToolError("Samsung answered HTTP {} to {}: {}".format(err.code, path, detail))
    except urllib.error.URLError as err:
        hint = tls_hint(err.reason) if isinstance(err.reason, ssl.SSLError) else ""
        raise CertificateToolError("Can't reach {}: {}{}".format(url, err.reason, hint))
    except http.client.HTTPException as err:  # e.g. IncompleteRead: the connection broke during the answer
        raise CertificateToolError("Broken answer from Samsung to {} ({!r}): try again".format(path, err))
    except OSError as err:
        raise CertificateToolError("Can't reach {}: {}".format(url, err))

    if not data.strip():
        raise CertificateToolError("Empty answer from Samsung to {}".format(path))

    return data


def looks_like_xml(text):
    start = (text or "").lstrip("﻿ \t\r\n")
    return start.startswith("<") and not re.match(r"<(!doctype\s+html|html)\b", start, re.IGNORECASE)


def request_author(token, csr, insecure=False):
    """Returns the author certificate (PEM)."""
    fields = [("access_token", token.access_token), ("user_id", token.user_id), ("platform", "VD")]
    return post(AUTHOR_PATH, fields, csr, "author.csr", insecure)


def request_distributor(token, csr, insecure=False):
    """Registers the TVs and returns (device profile XML, distributor certificate PEM)."""
    fields = [("access_token", token.access_token), ("user_id", token.user_id),
              ("privilege_level", "Public"), ("developer_type", "Individual")]
    profile = post(DISTRIBUTOR_V1_PATH, fields + [("platform", "VD")], csr, "distributor.csr", insecure)

    if not looks_like_xml(profile):
        raise CertificateToolError("Samsung answered without a device profile to {}: {}".format(
            DISTRIBUTOR_V1_PATH, error_detail(profile)))

    cert = post(DISTRIBUTOR_V3_PATH, fields, csr, "distributor.csr", insecure)
    return profile, cert
