"""Unit tests of the certificate tool modules."""

import json
import os
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "certificate"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from cryptography import x509  # noqa: E402
from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.serialization import pkcs12  # noqa: E402

import fakes  # noqa: E402
from samsung_certificate import CertificateToolError, duid, issuer, keys, login, sdb  # noqa: E402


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

    def run_login(self, request, timeout=10):
        urls = []
        result = {}

        def target():
            try:
                result["token"] = login.login(open_browser=False, timeout=timeout, show_url=urls.append)
            except CertificateToolError as err:
                result["error"] = err

        thread = threading.Thread(target=target)
        thread.start()
        while not urls and thread.is_alive():
            time.sleep(0.05)

        query = urllib.parse.parse_qs(urllib.parse.urlsplit(urls[0]).query)
        self.assertEqual(query["serviceID"], ["v285zxnl3h"])
        self.assertEqual(query["actionID"], ["StartOAuth2"])
        redirect = query["redirect_uri"][0]
        self.assertRegex(redirect, r"^http://localhost:48[01][0-9]/signin/callback$|^http://localhost:479[4-9]/signin/callback$")

        request(redirect.replace("localhost", "127.0.0.1"))
        thread.join(timeout + 5)
        return result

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
        with self.assertRaisesRegex(CertificateToolError, "HTTP 500 to /apis/v3/authors: refused"):
            issuer.request_author(self.token, keys.author_request(keys.new_key(), "J"))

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


if __name__ == "__main__":
    unittest.main()
