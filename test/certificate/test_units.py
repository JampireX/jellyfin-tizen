"""Unit tests of the certificate tool modules."""

import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "certificate"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from cryptography import x509  # noqa: E402
from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.serialization import pkcs12  # noqa: E402

import fakes  # noqa: E402
from samsung_certificate import CertificateToolError, cli, duid, issuer, keys, login, sdb  # noqa: E402


class DuidTest(unittest.TestCase):
    def test_normalize(self):
        self.assertEqual(duid.normalize("  abc-12#x.y:z= "), "ABC-12#X.Y:Z=")
        self.assertEqual(duid.normalize('"ABC"'), "ABC")
        for bad in ["", "   ", "AB CD", "AB/CD", "AB;rm", None]:
            with self.assertRaises(CertificateToolError, msg=bad):
                duid.normalize(bad)

    def test_merge_keeps_order_and_drops_duplicates(self):
        self.assertEqual(duid.merge(["b", "A"], ["a", "C"], []), ["B", "A", "C"])

    def test_merge_limit(self):
        with self.assertRaises(CertificateToolError):
            duid.merge(["D{}".format(i) for i in range(51)])

    def test_from_output(self):
        self.assertEqual(duid.from_output("ABC123\n"), "ABC123")
        self.assertEqual(duid.from_output("\r\n  abc123  \r\n"), "ABC123")
        self.assertEqual(duid.from_output("model: X\nDUID: xyz789\n"), "XYZ789")
        with self.assertRaises(CertificateToolError):
            duid.from_output("\n \n")

    def test_command_for(self):
        self.assertEqual(duid.command_for({"secure_protocol": "enabled", "product_version": "2.0"}), "0 getduid")
        self.assertEqual(duid.command_for({"secure_protocol": "yes", "product_version": "1.0"}), "0 getduidgadget")
        self.assertEqual(duid.command_for({"secure_protocol": "disabled"}), "/opt/etc/duid-gadget 2.0 2> /dev/null")
        self.assertEqual(duid.command_for({}), "/opt/etc/duid-gadget 2.0 2> /dev/null")

    def test_parse_capability(self):
        self.assertEqual(duid.parse_capability("secure_protocol:enabled\nProduct_Version = 2.0\nbad line\n"),
                         {"secure_protocol": "enabled", "product_version": "2.0"})


class SdbTest(unittest.TestCase):
    def tv(self, **kwargs):
        fake = fakes.FakeSdbd(**kwargs)
        self.addCleanup(fake.close)
        return fake

    def test_reads_duid_with_secure_protocol(self):
        fake = self.tv()
        self.assertEqual(sdb.read_duid("127.0.0.1", fake.port, timeout=5), "ABCDEF123456")

        handshake = fake.received[0]
        self.assertEqual(handshake[0], sdb.CNXN)
        self.assertEqual(handshake[1], 0x00100000, "Samsung's protocol version")
        self.assertEqual(handshake[6], b"host::\0")
        opened = [p[6] for p in fake.received if p[0] == sdb.OPEN]
        self.assertEqual(opened, [b"capability:\0", b"shell:0 getduid\0"])

    def test_packets_have_valid_checksum_and_magic(self):
        fake = self.tv()
        sdb.read_duid("127.0.0.1", fake.port, timeout=5)
        for command, _, _, length, checksum, magic, payload in fake.received:
            self.assertEqual(magic, command ^ 0xFFFFFFFF)
            self.assertEqual(length, len(payload))
            self.assertEqual(checksum, sum(payload) & 0xFFFFFFFF)

    def test_acknowledges_writes_with_the_right_ids(self):
        fake = self.tv()
        sdb.read_duid("127.0.0.1", fake.port, timeout=5)
        okays = [p for p in fake.received if p[0] == sdb.OKAY]
        self.assertTrue(okays)
        for _, local, remote, *_ in okays:
            self.assertIn(local, (1, 2))
            self.assertGreater(remote, 100)

    def test_old_tv_without_secure_protocol(self):
        fake = self.tv(capability="secure_protocol:disabled\n",
                       outputs={"/opt/etc/duid-gadget 2.0 2> /dev/null": "OLD123\n"})
        self.assertEqual(sdb.read_duid("127.0.0.1", fake.port, timeout=5), "OLD123")

    def test_auth_request_is_an_error(self):
        fake = self.tv(auth=True)
        with self.assertRaisesRegex(CertificateToolError, "key authentication"):
            sdb.read_duid("127.0.0.1", fake.port, timeout=5)

    def test_refused_service_is_an_error(self):
        fake = self.tv(refuse=True)
        with self.assertRaisesRegex(CertificateToolError, "refused"):
            sdb.read_duid("127.0.0.1", fake.port, timeout=5)

    def test_unreachable_tv_explains_host_pc_ip(self):
        closed = socket.socket()
        closed.bind(("127.0.0.1", 0))
        port = closed.getsockname()[1]
        closed.close()
        with self.assertRaisesRegex(CertificateToolError, "Host PC IP"):
            sdb.read_duid("127.0.0.1", port, timeout=2)


class KeysTest(unittest.TestCase):
    def setUp(self):
        self.key = keys.new_key()

    def test_author_request(self):
        csr = x509.load_pem_x509_csr(keys.author_request(self.key, "Jellyfin").encode())
        self.assertTrue(csr.is_signature_valid)
        self.assertEqual(csr.subject.rfc4514_string(), "CN=Jellyfin")
        self.assertIsInstance(csr.signature_hash_algorithm, hashes.SHA512)
        self.assertEqual(csr.public_key().key_size, 2048)
        self.assertEqual(len(csr.extensions), 0)

    def test_distributor_request(self):
        csr = x509.load_pem_x509_csr(keys.distributor_request(self.key, ["AAA", "BBB"]).encode())
        self.assertTrue(csr.is_signature_valid)
        self.assertEqual(csr.subject.rfc4514_string(), "CN=TizenSDK")
        self.assertIsInstance(csr.signature_hash_algorithm, hashes.SHA512)
        san = csr.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        self.assertEqual(san.get_values_for_type(x509.UniformResourceIdentifier),
                         ["URN:tizen:packageid=", "URN:tizen:deviceid=AAA", "URN:tizen:deviceid=BBB"])

    def test_bundled_samsung_cas(self):
        os.environ.pop("JELLYFIN_TIZEN_SAMSUNG_CA_DIR", None)
        self.assertIn("Samsung VD Author CA", keys.load_ca(keys.AUTHOR_CA).subject.rfc4514_string())
        self.assertIn("VD DEVELOPER Public CA Class", keys.load_ca(keys.DISTRIBUTOR_CA).subject.rfc4514_string())

    def test_modified_ca_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            fakes.TestCA("Fake").write(Path(tmp) / keys.AUTHOR_CA)
            original = keys._DEFAULT_CA_DIR
            keys._DEFAULT_CA_DIR = Path(tmp)
            try:
                with self.assertRaisesRegex(CertificateToolError, "fingerprint"):
                    keys.load_ca(keys.AUTHOR_CA)
            finally:
                keys._DEFAULT_CA_DIR = original

    def test_check_issued(self):
        ca = fakes.TestCA("CA")
        csr = x509.load_pem_x509_csr(keys.author_request(self.key, "J").encode())
        cert = keys.check_issued(ca.issue(csr), self.key, ca.cert, "author")
        self.assertEqual(cert.subject.rfc4514_string(), "CN=J")

        with self.assertRaisesRegex(CertificateToolError, "unexpected CA"):
            keys.check_issued(fakes.TestCA("Other").issue(csr), self.key, ca.cert, "author")
        with self.assertRaisesRegex(CertificateToolError, "another key"):
            keys.check_issued(ca.issue(csr, key=keys.new_key()), self.key, ca.cert, "author")
        with self.assertRaisesRegex(CertificateToolError, "without a author certificate: Error 42"):
            keys.check_issued("Error 42", self.key, ca.cert, "author")

    def test_keystore_round_trip_and_legacy_encryption(self):
        ca = fakes.TestCA("CA")
        cert = x509.load_pem_x509_certificate(
            ca.issue(x509.load_pem_x509_csr(keys.author_request(self.key, "J").encode())).encode())
        data = keys.keystore("author", self.key, cert, ca.cert, "Passw0rd!")

        key, loaded, extra = pkcs12.load_key_and_certificates(data, b"Passw0rd!")
        self.assertEqual(key.private_numbers(), self.key.private_numbers())
        self.assertEqual(loaded, cert)
        self.assertEqual(extra, [ca.cert])

        self.assertEqual(keys.load_keystore(data, "Passw0rd!")[1], cert)
        with self.assertRaisesRegex(CertificateToolError, "Wrong password"):
            keys.load_keystore(data, "wrong")

        # PBE-SHA1-3DES (OID 1.2.840.113549.1.12.1.3) instead of PBES2, readable by the Java of the Tizen CLI
        self.assertIn(bytes.fromhex("2a864886f70d010c0103"), data)
        self.assertNotIn(bytes.fromhex("2a864886f70d01050d"), data, "no PBES2")

    def test_device_ids(self):
        ca = fakes.TestCA("CA")
        csr = x509.load_pem_x509_csr(keys.distributor_request(self.key, ["AAA", "BBB"]).encode())
        cert = x509.load_pem_x509_certificate(ca.issue(csr).encode())
        self.assertEqual(keys.device_ids(cert), ["AAA", "BBB"])
        self.assertEqual(keys.device_ids(None), [])

    def test_missing_devices(self):
        ca = fakes.TestCA("CA")
        csr = x509.load_pem_x509_csr(keys.distributor_request(self.key, ["AAA", "BBB"]).encode())
        cert = x509.load_pem_x509_certificate(ca.issue(csr).encode())
        self.assertEqual(keys.missing_devices(cert, ["AAA", "bbb"]), [])
        self.assertEqual(keys.missing_devices(cert, ["AAA", "CCC", "DDD"]), ["CCC", "DDD"])


class LoginTest(unittest.TestCase):
    def test_extract_code(self):
        blob = json.dumps(fakes.TOKEN)
        self.assertEqual(login.extract_code("state=x&code=" + urllib.parse.quote(blob, safe=""), ""), blob)
        self.assertEqual(login.extract_code("", "code=" + urllib.parse.quote(blob)), blob)
        # A form value is decoded once, `=` padding inside stays intact
        self.assertEqual(login.extract_code("code=" + urllib.parse.quote('{"a":"b=="}'), ""), '{"a":"b=="}')
        self.assertIsNone(login.extract_code("other=1", "x=2"))

    def test_parse_token(self):
        token = login.parse_token(json.dumps(fakes.TOKEN))
        self.assertEqual(token, login.Token("token-123", "user-42", "user@example.com"))
        for bad in ["not json", "{}", json.dumps({"access_token": "", "userId": "u"})]:
            with self.assertRaises(CertificateToolError):
                login.parse_token(bad)

    def start_login(self, timeout=10):
        """Start login() in a thread. Returns (callback URL, result, thread)."""
        urls = []
        result = {}

        def target():
            try:
                result["token"] = login.login(open_browser=False, timeout=timeout, show_url=urls.append)
            except CertificateToolError as err:
                result["error"] = err

        thread = threading.Thread(target=target, daemon=True)
        thread.start()
        while not urls and thread.is_alive():
            time.sleep(0.05)

        query = urllib.parse.parse_qs(urllib.parse.urlsplit(urls[0]).query)
        self.assertEqual(query["serviceID"], ["v285zxnl3h"])
        self.assertEqual(query["actionID"], ["StartOAuth2"])
        redirect = query["redirect_uri"][0]
        self.assertRegex(redirect, r"^http://localhost:48[01][0-9]/signin/callback$|^http://localhost:479[4-9]/signin/callback$")
        return redirect.replace("localhost", "127.0.0.1"), result, thread

    def run_login(self, request, timeout=10):
        callback, result, thread = self.start_login(timeout)
        request(callback)
        thread.join(timeout + 5)
        return result

    def post_token(self, callback):
        data = ("code=" + urllib.parse.quote(json.dumps(fakes.TOKEN), safe="")).encode()
        with urllib.request.urlopen(urllib.request.Request(callback, data=data), timeout=5) as response:
            self.assertIn(b"Login successful", response.read())

    def idle_connection(self, callback):
        """A connection that sends nothing, like a browser's preconnect."""
        sock = socket.create_connection(("127.0.0.1", urllib.parse.urlsplit(callback).port), timeout=5)
        self.addCleanup(sock.close)
        return sock

    def test_login_via_form_post(self):
        def post(callback):
            data = ("code=" + urllib.parse.quote(json.dumps(fakes.TOKEN), safe="")).encode()
            with urllib.request.urlopen(urllib.request.Request(callback, data=data)) as response:
                self.assertIn(b"Login successful", response.read())

        self.assertEqual(self.run_login(post)["token"].user_id, "user-42")

    def test_login_via_query_and_other_paths_ignored(self):
        def get(callback):
            base = callback.rsplit("/signin/callback", 1)[0]
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(base + "/favicon.ico")
            self.assertEqual(ctx.exception.code, 404)
            urllib.request.urlopen(callback + "?code=" + urllib.parse.quote(json.dumps(fakes.TOKEN))).read()

        self.assertEqual(self.run_login(get)["token"].access_token, "token-123")

    def test_bad_callback_fails_the_login(self):
        def post(callback):
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(urllib.request.Request(callback, data=b"code=garbage"))
            self.assertEqual(ctx.exception.code, 400)

        self.assertIn("Unexpected login answer", str(self.run_login(post)["error"]))

    def test_timeout(self):
        result = self.run_login(lambda callback: None, timeout=1)
        self.assertIn("No login within", str(result["error"]))

    def test_idle_connection_doesnt_block_the_callback(self):
        callback, result, thread = self.start_login(timeout=30)
        self.idle_connection(callback)
        time.sleep(0.3)  # the server has accepted it

        started = time.monotonic()
        self.post_token(callback)
        thread.join(5)
        self.assertFalse(thread.is_alive(), "login() returns although the idle connection is still open")
        self.assertEqual(result["token"].user_id, "user-42")
        self.assertLess(time.monotonic() - started, login.CONNECTION_TIMEOUT / 2, "not after the idle timeout")

    def test_idle_connection_doesnt_stop_the_deadline(self):
        callback, result, thread = self.start_login(timeout=2)
        self.idle_connection(callback)
        thread.join(5)
        self.assertFalse(thread.is_alive(), "the login is still waiting after its deadline")
        self.assertIn("No login within", str(result["error"]))

    def test_idle_connection_is_closed_after_a_timeout(self):
        self.assertLessEqual(login._Handler.timeout, 30)

        with mock.patch.object(login._Handler, "timeout", 0.5):
            callback, result, thread = self.start_login(timeout=30)
            sock = self.idle_connection(callback)
            started = time.monotonic()
            try:
                self.assertEqual(sock.recv(1), b"")
            except ConnectionResetError:
                pass
            self.assertLess(time.monotonic() - started, 3)

            self.post_token(callback)
            thread.join(5)
        self.assertEqual(result["token"].user_id, "user-42")

    def test_port_of_another_process_is_skipped(self):
        # E.g. an earlier run still waiting for its login: the redirect must not reach it
        port = None
        for candidate in login.PORTS:
            with socket.socket() as probe:
                try:
                    probe.bind(("127.0.0.1", candidate))
                except OSError:
                    continue
            port = candidate
            break
        self.assertIsNotNone(port)

        holder = subprocess.Popen(
            [sys.executable, "-c",
             "import socket, sys\n"
             "s = socket.socket()\n"
             "s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)  # like the HTTPServer of an earlier run\n"
             "s.bind(('127.0.0.1', {})); s.listen(5)\n"
             "print('ready', flush=True)\n"
             "sys.stdin.read()\n".format(port)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(holder.stdin.close)
        self.addCleanup(holder.wait)
        self.addCleanup(holder.kill)
        self.assertEqual(holder.stdout.readline().strip(), "ready")
        holder.stdout.close()

        callback, result, thread = self.start_login(timeout=10)
        self.assertNotEqual(urllib.parse.urlsplit(callback).port, port)
        self.post_token(callback)
        thread.join(5)
        self.assertEqual(result["token"].user_id, "user-42")

    def test_exclusive_bind_on_windows(self):
        # SO_EXCLUSIVEADDRUSE exists only on Windows: SO_KEEPALIVE stands in for it to show that it is set
        with mock.patch.object(login, "_WINDOWS", True), \
                mock.patch.object(socket, "SO_EXCLUSIVEADDRUSE", socket.SO_KEEPALIVE, create=True):
            server = login._bind()
        self.addCleanup(server.server_close)
        self.assertEqual(server.socket.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR), 0)
        self.assertNotEqual(server.socket.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE), 0)

    def test_reuse_address_elsewhere(self):
        with mock.patch.object(login, "_WINDOWS", False):
            server = login._bind()
        self.addCleanup(server.server_close)
        self.assertNotEqual(server.socket.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR), 0)


class IssuerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.service = fakes.SamsungService(self.tmp.name)
        self.addCleanup(self.service.close)
        self.original = issuer.BASE_URL
        issuer.BASE_URL = self.service.url
        self.addCleanup(setattr, issuer, "BASE_URL", self.original)
        self.token = login.Token("token-123", "user-42", "user@example.com")

    def test_author_request(self):
        csr = keys.author_request(keys.new_key(), "J")
        pem = issuer.request_author(self.token, csr)

        self.assertIn("BEGIN CERTIFICATE", pem)
        path, fields, files = self.service.requests[0]
        self.assertEqual(path, "/apis/v3/authors")
        self.assertEqual(fields, {"access_token": "token-123", "user_id": "user-42", "platform": "VD"})
        self.assertEqual(files["csr"][0], "author.csr")
        self.assertEqual(files["csr"][1], "application/octet-stream")
        self.assertEqual(files["csr"][2].decode().strip(), csr.strip())

    def test_distributor_requests(self):
        csr = keys.distributor_request(keys.new_key(), ["AAA"])
        profile, pem = issuer.request_distributor(self.token, csr)

        self.assertEqual(profile, fakes.DEVICE_PROFILE)
        self.assertIn("BEGIN CERTIFICATE", pem)
        (path1, fields1, files1), (path3, fields3, files3) = self.service.requests
        self.assertEqual(path1, "/apis/v1/distributors")
        self.assertEqual(fields1, {"access_token": "token-123", "user_id": "user-42", "privilege_level": "Public",
                                   "developer_type": "Individual", "platform": "VD"})
        self.assertEqual(path3, "/apis/v3/distributors")
        self.assertNotIn("platform", fields3)
        self.assertEqual(files1["csr"][0], "distributor.csr")
        self.assertEqual(files1["csr"][2], files3["csr"][2])

    def test_rate_limit(self):
        self.service.status = 403
        with self.assertRaisesRegex(CertificateToolError, "too many requests"):
            issuer.request_author(self.token, keys.author_request(keys.new_key(), "J"))

    def test_http_error(self):
        self.service.status = 500
        with self.assertRaisesRegex(CertificateToolError, "HTTP 500 to /apis/v3/authors: REQUEST_REFUSED: refused$"):
            issuer.request_author(self.token, keys.author_request(keys.new_key(), "J"))

    def test_error_detail(self):
        self.assertEqual(issuer.error_detail('{"error": {"code": "E1", "message": "Bad CSR"}}'), "E1: Bad CSR")
        self.assertEqual(issuer.error_detail('{"error": "denied"}'), "denied")
        self.assertEqual(issuer.error_detail('{"other": 1}'), '{"other": 1}')
        self.assertEqual(issuer.error_detail("  plain text \n"), "plain text")
        self.assertEqual(len(issuer.error_detail("x" * 1000)), 300)

    def test_bad_token_is_a_login_error(self):
        token = login.Token("expired", "user-42", "")
        with self.assertRaisesRegex(CertificateToolError, r"didn't accept the login \(HTTP 401: UNAUTHORIZED: "
                                                          r"Invalid access token\): .*log in"):
            issuer.request_author(token, keys.author_request(keys.new_key(), "J"))

    def test_truncated_answer(self):
        # http.client.IncompleteRead is no OSError: it used to end the script with a traceback
        self.service.truncate = {"/apis/v3/authors"}
        with self.assertRaisesRegex(CertificateToolError, "Broken answer from Samsung to /apis/v3/authors "
                                                          r"\(IncompleteRead"):
            issuer.request_author(self.token, keys.author_request(keys.new_key(), "J"))

    def test_device_profile_must_be_xml(self):
        self.service.profile = '{"error": {"code": "E2", "message": "No profile"}}'
        with self.assertRaisesRegex(CertificateToolError, "without a device profile to /apis/v1/distributors: "
                                                          "E2: No profile"):
            issuer.request_distributor(self.token, keys.distributor_request(keys.new_key(), ["AAA"]))
        self.assertEqual([r[0] for r in self.service.requests], ["/apis/v1/distributors"],
                         "no distributor certificate is requested after a bad profile")

    def test_looks_like_xml(self):
        self.assertTrue(issuer.looks_like_xml(fakes.DEVICE_PROFILE))
        self.assertTrue(issuer.looks_like_xml("﻿\r\n <profile/>"))
        for bad in ["", "OK", '{"a": 1}', "<!DOCTYPE html><html></html>", "<HTML><body>Error</body>"]:
            self.assertFalse(issuer.looks_like_xml(bad), bad)

    def test_unreachable(self):
        issuer.BASE_URL = "http://127.0.0.1:1"
        with self.assertRaisesRegex(CertificateToolError, "Can't reach"):
            issuer.request_author(self.token, keys.author_request(keys.new_key(), "J"))

    def test_multipart_format(self):
        body, content_type = issuer.multipart([("a", "1")], "csr", "x.csr", "DATA")
        boundary = content_type.split("boundary=")[1]
        self.assertTrue(content_type.startswith("multipart/form-data; boundary=----jellyfin-tizen-"))
        self.assertEqual(body, (
            '--{b}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n'
            '--{b}\r\nContent-Disposition: form-data; name="csr"; filename="x.csr"\r\n'
            'Content-Type: application/octet-stream\r\n\r\nDATA\r\n--{b}--\r\n').format(b=boundary).encode())


class TlsTest(unittest.TestCase):
    """The service over HTTPS with a certificate this Python doesn't know (e.g. python.org Python on macOS)."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.tls_ca = fakes.TestCA("Test TLS CA")
        self.service = fakes.SamsungService(self.tmp, tls_ca=self.tls_ca)
        self.addCleanup(self.service.close)
        self.addCleanup(setattr, issuer, "BASE_URL", issuer.BASE_URL)
        issuer.BASE_URL = self.service.url
        self.token = login.Token("token-123", "user-42", "user@example.com")
        self.csr = keys.author_request(keys.new_key(), "J")

    def test_hint_names_the_causes_and_insecure_last(self):
        with mock.patch.dict(sys.modules, {"certifi": None}):
            with self.assertRaises(CertificateToolError) as ctx:
                issuer.request_author(self.token, self.csr)

        message = str(ctx.exception)
        for text in ["CERTIFICATE_VERIFY_FAILED", "no CA certificates", "Install Certificates.command",
                     '"{}" -m pip install certifi'.format(sys.executable), "antivirus", "--insecure"]:
            self.assertIn(text, message)
        self.assertGreater(message.index("--insecure"), message.index("certifi"))
        self.assertGreater(message.index("--insecure"), message.index("antivirus"))
        self.assertEqual(self.service.requests, [], "nothing is sent over unverified TLS")

    def test_certifi_bundle_is_used_when_installed(self):
        bundle = self.tmp / "cacert.pem"
        self.tls_ca.write(bundle)
        certifi = types.ModuleType("certifi")
        certifi.where = lambda: str(bundle)

        with mock.patch.dict(sys.modules, {"certifi": certifi}):
            self.assertIn("BEGIN CERTIFICATE", issuer.request_author(self.token, self.csr))
            self.assertEqual(issuer.tls_context().verify_mode, issuer.ssl.CERT_REQUIRED)

    def test_without_certifi_urllib_default_is_used(self):
        with mock.patch.dict(sys.modules, {"certifi": None}):
            self.assertIsNone(issuer.tls_context())

    def test_insecure(self):
        with mock.patch.dict(sys.modules, {"certifi": None}):
            self.assertIn("BEGIN CERTIFICATE", issuer.request_author(self.token, self.csr, insecure=True))


class ChecksTest(unittest.TestCase):
    def test_password_must_not_end_with_equals(self):
        cli.check_password("Jellyf1n=x")
        with self.assertRaisesRegex(CertificateToolError, "must not end with '='"):
            cli.check_password("Jellyf1n=")

    def test_name(self):
        for name in ["Jellyfin", "My Name", "x" * 64, "Я" * 32]:
            cli.check_name(name)
            keys.author_request(keys.new_key(), name)  # cryptography accepts it too
        for name in ["", "   ", "x" * 65, "Я" * 33, "a\nb", "a\tb", "\udcff"]:
            with self.assertRaisesRegex(CertificateToolError, "--name", msg=repr(name)):
                cli.check_name(name)


class WriteFilesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.out = Path(tmp.name)

    def files(self):
        return {p.name: p.read_bytes() for p in self.out.iterdir()}

    @unittest.skipUnless(os.name == "posix", "file modes")
    def test_secrets_are_owner_only_from_the_start(self):
        real_open = os.open
        modes = {}

        def record(path, flags, mode=0o777, *args, **kwargs):
            modes[os.path.basename(path)] = (flags, mode)
            return real_open(path, flags, mode, *args, **kwargs)

        old_umask = os.umask(0)
        try:
            with mock.patch.object(cli.os, "open", side_effect=record):
                cli.write_files(self.out, [("secret", b"1", True), ("public", b"2", False)])
        finally:
            os.umask(old_umask)

        self.assertEqual(modes["secret.tmp"][1], 0o600, "created owner-only, not chmod-ed later")
        self.assertTrue(modes["secret.tmp"][0] & os.O_EXCL, "never through an existing file or link")
        self.assertEqual(stat.S_IMODE((self.out / "secret").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.out / "public").stat().st_mode), 0o666)
        self.assertEqual(self.files(), {"secret": b"1", "public": b"2"})

    def test_failed_write_leaves_no_tmp_and_changes_nothing(self):
        (self.out / "a").write_bytes(b"old")
        with mock.patch.object(cli.os, "fsync", side_effect=OSError(28, "No space left on device")):
            with self.assertRaisesRegex(CertificateToolError, "No space left on device.*Nothing was changed"):
                cli.write_files(self.out, [("a", b"new", True), ("b", b"new", False)])
        self.assertEqual(self.files(), {"a": b"old"})

    def test_failed_rename_restores_the_previous_files(self):
        for name in ["author.p12", "distributor.p12", "passwords.env"]:
            (self.out / name).write_bytes(b"old " + name.encode())
        before = self.files()
        real_replace = os.replace

        def replace(src, dst):
            if os.path.basename(dst) == "passwords.env" and src.endswith(".tmp"):
                raise PermissionError(13, "Access is denied", dst)
            return real_replace(src, dst)

        with mock.patch.object(cli.os, "replace", side_effect=replace):
            with self.assertRaisesRegex(CertificateToolError, "Access is denied.*Nothing was changed"):
                cli.write_files(self.out, [("author.p12", b"new", True), ("author.crt", b"new", False),
                                           ("distributor.p12", b"new", True), ("passwords.env", b"new", True)],
                                keep_old={"author.p12": "author.p12.old"})
        self.assertEqual(self.files(), before, "the old set, without .tmp, .previous or a new author.crt")

    def test_previous_version_is_kept_and_leftovers_are_replaced(self):
        (self.out / "author.p12").write_bytes(b"old")
        (self.out / "author.p12.tmp").write_bytes(b"left by an interrupted run")
        (self.out / "passwords.env").write_bytes(b"old pw")
        (self.out / "passwords.env.bak").write_bytes(b"a backup of the user")
        cli.write_files(self.out, [("author.p12", b"new", True), ("passwords.env", b"pw", True)],
                        keep_old={"author.p12": "author.p12.old"})
        self.assertEqual(self.files(), {"author.p12": b"new", "author.p12.old": b"old", "passwords.env": b"pw",
                                        "passwords.env.bak": b"a backup of the user"})

    def test_line_endings_are_kept(self):
        cli.write_files(self.out, [("passwords.env", b"CERT_PASSWORD=x\n", True)])
        self.assertEqual((self.out / "passwords.env").read_bytes(), b"CERT_PASSWORD=x\n")

    def test_folder_in_the_way(self):
        (self.out / "distributor.p12").mkdir()
        with self.assertRaisesRegex(CertificateToolError, "is a folder"):
            cli.write_files(self.out, [("author.p12", b"new", True), ("distributor.p12", b"new", True)])
        self.assertEqual(sorted(self.files_or_dirs()), ["distributor.p12"])

    def files_or_dirs(self):
        return [p.name for p in self.out.iterdir()]


class ExistingDuidsTest(unittest.TestCase):
    PASSWORD = "Passw0rd!"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.out = Path(tmp.name)
        ca = fakes.TestCA("CA")
        key = keys.new_key()
        csr = x509.load_pem_x509_csr(keys.distributor_request(key, ["AAA", "BBB"]).encode())
        cert = x509.load_pem_x509_certificate(ca.issue(csr).encode())
        self.crt = keys.cert_pem(cert).encode()
        self.p12 = keys.keystore("distributor", key, cert, ca.cert, self.PASSWORD)
        patcher = mock.patch.object(cli, "log")
        self.log = patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, crt=None, p12=None):
        if crt is not None:
            (self.out / "distributor.crt").write_bytes(crt)
        if p12 is not None:
            (self.out / "distributor.p12").write_bytes(p12)

    def test_none(self):
        self.assertEqual(cli.existing_duids(self.out, self.PASSWORD), ([], []))

    def test_from_the_crt(self):
        self.write(crt=self.crt)
        self.assertEqual(cli.existing_duids(self.out, "any"), (["AAA", "BBB"], ["distributor.crt"]))

    def test_from_the_p12_without_crt(self):
        # The files copied back from the NAS: there is no distributor.crt
        self.write(p12=self.p12)
        self.assertEqual(cli.existing_duids(self.out, self.PASSWORD), (["AAA", "BBB"], ["distributor.p12"]))

    def test_from_both(self):
        self.write(crt=self.crt, p12=self.p12)
        self.assertEqual(cli.existing_duids(self.out, self.PASSWORD),
                         (["AAA", "BBB"], ["distributor.crt", "distributor.p12"]))

    def test_p12_with_another_password(self):
        self.write(p12=self.p12)
        with self.assertRaisesRegex(CertificateToolError, "doesn't open with this password, so the TVs in it "
                                                          "are unknown"):
            cli.existing_duids(self.out, "Other1234")

        # With a new password (--new-author) the crt still tells the TVs
        self.write(crt=self.crt)
        self.assertEqual(cli.existing_duids(self.out, "Other1234"), (["AAA", "BBB"], ["distributor.crt"]))
        self.log.assert_called_once_with("Note: distributor.p12 doesn't open with this password, "
                                         "the TVs are taken from distributor.crt")

    def test_unreadable_crt(self):
        self.write(crt=b"garbage")
        with self.assertRaisesRegex(CertificateToolError, "distributor.crt in .* can't be read"):
            cli.existing_duids(self.out, self.PASSWORD)

        self.write(p12=self.p12)
        self.assertEqual(cli.existing_duids(self.out, self.PASSWORD), (["AAA", "BBB"], ["distributor.p12"]))
        self.log.assert_called_once_with("Note: distributor.crt can't be read, the TVs are taken from distributor.p12")


if __name__ == "__main__":
    unittest.main()
