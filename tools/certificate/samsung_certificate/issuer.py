"""Requests to Samsung's certificate service (multipart/form-data, the request as a file part `csr`)."""

import os
import secrets
import ssl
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


def post(path, fields, csr, csr_name, insecure=False):
    body, content_type = multipart(fields, "csr", csr_name, csr)
    url = BASE_URL.rstrip("/") + path
    request = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": content_type})
    context = ssl._create_unverified_context() if insecure else None  # noqa: S323 (opt-in, like Samsung's tool)

    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT, context=context) as response:
            data = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        if err.code == 403:
            raise CertificateToolError("Samsung refused the request (HTTP 403): too many requests, try again later")
        detail = err.read().decode("utf-8", "replace").strip()[:300]
        raise CertificateToolError("Samsung answered HTTP {} to {}: {}".format(err.code, path, detail))
    except urllib.error.URLError as err:
        hint = " (try --insecure if your network intercepts TLS)" if isinstance(err.reason, ssl.SSLError) else ""
        raise CertificateToolError("Can't reach {}: {}{}".format(url, err.reason, hint))
    except OSError as err:
        raise CertificateToolError("Can't reach {}: {}".format(url, err))

    if not data.strip():
        raise CertificateToolError("Empty answer from Samsung to {}".format(path))

    return data


def request_author(token, csr, insecure=False):
    """Returns the author certificate (PEM)."""
    fields = [("access_token", token.access_token), ("user_id", token.user_id), ("platform", "VD")]
    return post(AUTHOR_PATH, fields, csr, "author.csr", insecure)


def request_distributor(token, csr, insecure=False):
    """Registers the TVs and returns (device profile XML, distributor certificate PEM)."""
    fields = [("access_token", token.access_token), ("user_id", token.user_id),
              ("privilege_level", "Public"), ("developer_type", "Individual")]
    profile = post(DISTRIBUTOR_V1_PATH, fields + [("platform", "VD")], csr, "distributor.csr", insecure)
    cert = post(DISTRIBUTOR_V3_PATH, fields, csr, "distributor.csr", insecure)
    return profile, cert
