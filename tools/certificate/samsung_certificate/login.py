"""Samsung Account login: the browser is sent to Samsung, which redirects back to a local callback."""

import http.server
import json
import os
import socket
import threading
import time
import urllib.parse
import webbrowser
from collections import namedtuple

from . import CertificateToolError

# Overrides are for tests only
LOGIN_URL = os.environ.get("JELLYFIN_TIZEN_SAMSUNG_LOGIN_URL", "https://account.samsung.com/mobile/account/check.do")
SERVICE_ID = "v285zxnl3h"  # Samsung's client for Tizen tools
CALLBACK_PATH = "/signin/callback"
PORTS = range(4794, 4814)
TIMEOUT = 300
CONNECTION_TIMEOUT = 10  # an idle connection (e.g. a browser's preconnect) is closed after this
_WINDOWS = os.name == "nt"

Token = namedtuple("Token", "access_token user_id email")

_PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8"><title>Jellyfin Tizen</title></head>
<body style="font-family: sans-serif; text-align: center; padding: 50px"><h1>{}</h1><p>{}</p></body></html>"""


def extract_code(body, query):
    """The `code` of the callback: a form field (decoded once, like Samsung's tool) or a query parameter."""
    for pair in (body or "").split("&"):
        key, sep, value = pair.partition("=")
        if sep and key == "code":
            return urllib.parse.unquote(value)

    values = urllib.parse.parse_qs(query or "").get("code")
    return values[0] if values else None


def parse_token(code):
    try:
        data = json.loads(code)
        token = Token(data["access_token"], data["userId"], data.get("inputEmailID", ""))
    except (ValueError, KeyError, TypeError):
        raise CertificateToolError("Unexpected login answer from Samsung")

    if not token.access_token or not token.user_id:
        raise CertificateToolError("Samsung login returned no token")

    return token


class _Handler(http.server.BaseHTTPRequestHandler):
    # Every connection has its own thread (see _Server) and a read timeout, so a connection the
    # browser opens and leaves idle neither blocks the real callback nor outlives the deadline
    timeout = CONNECTION_TIMEOUT

    def log_message(self, *args):
        pass

    def _answer(self, code, title, text):
        body = _PAGE.format(title, text).encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle(self, body):
        url = urllib.parse.urlsplit(self.path)

        if url.path != CALLBACK_PATH:
            self._answer(404, "Not found", "")
            return

        try:
            code = extract_code(body, url.query)
            if not code:
                raise CertificateToolError("Samsung login returned no code")
            result = parse_token(code)
        except CertificateToolError as err:
            result = err

        # Answer first: the script may exit as soon as it has the result
        try:
            if isinstance(result, Exception):
                self._answer(400, "Login failed", str(result))
            else:
                self._answer(200, "Login successful", "You can close this window and return to the script.")
        finally:
            self.server.set_result(result)

    def do_GET(self):
        self._handle("")

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        self._handle(self.rfile.read(length).decode("utf-8", "replace"))


class _Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False  # don't wait for idle connections of the browser when closing

    def __init__(self, address):
        # On Windows SO_REUSEADDR lets a socket bind a port another process still listens on, and the
        # redirect could reach that process (e.g. another run of the script): bind exclusively there
        self.allow_reuse_address = not _WINDOWS
        self.result = None
        self._lock = threading.Lock()
        super().__init__(address, _Handler)

    def server_bind(self):
        exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
        if _WINDOWS and exclusive is not None:
            self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        super().server_bind()

    def set_result(self, result):
        with self._lock:
            if self.result is None:
                self.result = result

    def handle_error(self, request, client_address):
        pass  # a connection the browser closed or left idle; no traceback


def _bind():
    for port in PORTS:
        try:
            # Loopback only: the redirect goes to localhost, nobody else should post a token here
            return _Server(("127.0.0.1", port))
        except OSError:
            continue

    raise CertificateToolError("No free port for the login callback ({}-{})".format(PORTS[0], PORTS[-1]))


def login(open_browser=True, timeout=TIMEOUT, show_url=print):
    """Log in to a Samsung Account in the browser and return the Token."""
    server = _bind()
    # handle_request() returns at least this often: the result of a handler thread is seen soon,
    # and the deadline and Ctrl+C (also on Windows) work
    server.timeout = 0.25

    port = server.server_address[1]
    redirect = "http://localhost:{}{}".format(port, CALLBACK_PATH)
    url = "{}?serviceID={}&actionID=StartOAuth2&accessToken=Y&redirect_uri={}".format(
        LOGIN_URL, SERVICE_ID, urllib.parse.quote(redirect, safe=""))

    show_url(url)

    if open_browser:
        try:
            webbrowser.open(url)
        except webbrowser.Error:
            pass

    deadline = time.monotonic() + timeout

    try:
        while server.result is None:
            if time.monotonic() > deadline:
                raise CertificateToolError("No login within {} minutes".format(timeout // 60))
            server.handle_request()  # starts a thread for a connection and returns
    finally:
        server.server_close()

    if isinstance(server.result, Exception):
        raise server.result

    return server.result
