"""Fakes for testing the certificate tool: Samsung's certificate service with test CAs, and a TV's sdbd."""

import datetime
import email
import email.policy
import http.server
import json
import socket
import ssl
import struct
import threading
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

TOKEN = {"access_token": "token-123", "userId": "user-42", "inputEmailID": "user@example.com"}
DEVICE_PROFILE = '<?xml version="1.0" encoding="UTF-8"?><profile><deviceid>TEST</deviceid></profile>'
PACKAGE_URI = "URN:tizen:packageid="
DEVICE_URI_PREFIX = "URN:tizen:deviceid="


def _name(cn):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])


class TestCA:
    def __init__(self, cn):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        now = datetime.datetime.now(datetime.timezone.utc)
        self.cert = (x509.CertificateBuilder().subject_name(_name(cn)).issuer_name(_name(cn))
                     .public_key(self.key.public_key()).serial_number(x509.random_serial_number())
                     .not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=3650))
                     .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
                     .add_extension(x509.KeyUsage(digital_signature=False, content_commitment=False,
                                                  key_encipherment=False, data_encipherment=False, key_agreement=False,
                                                  key_cert_sign=True, crl_sign=True, encipher_only=False,
                                                  decipher_only=False), critical=True)
                     .add_extension(x509.SubjectKeyIdentifier.from_public_key(self.key.public_key()), critical=False)
                     .sign(self.key, hashes.SHA256()))

    def issue(self, csr, days=365, key=None, extensions=None):
        """A certificate for the CSR, with the CSR's extensions or `extensions` (values, not critical)."""
        now = datetime.datetime.now(datetime.timezone.utc)
        builder = (x509.CertificateBuilder().subject_name(csr.subject).issuer_name(self.cert.subject)
                   .public_key(key.public_key() if key else csr.public_key()).serial_number(x509.random_serial_number())
                   .not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=days)))
        if extensions is None:
            for extension in csr.extensions:
                builder = builder.add_extension(extension.value, extension.critical)
        else:
            for value in extensions:
                builder = builder.add_extension(value, False)
        return builder.sign(self.key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM).decode()

    def server_context(self, host="127.0.0.1"):
        """A TLS server context with a certificate for `host` issued by this CA."""
        import ipaddress
        import tempfile

        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        now = datetime.datetime.now(datetime.timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(_name(host)).issuer_name(self.cert.subject)
                .public_key(key.public_key()).serial_number(x509.random_serial_number())
                .not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=30))
                .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(host))]), False)
                # Python 3.13+ verifies strictly (VERIFY_X509_STRICT): a real server certificate has these
                .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
                .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(self.key.public_key()), critical=False)
                .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
                .add_extension(x509.ExtendedKeyUsage([x509.oid.ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
                .sign(self.key, hashes.SHA256()))

        with tempfile.TemporaryDirectory() as tmp:
            cert_file, key_file = Path(tmp) / "cert.pem", Path(tmp) / "key.pem"
            cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
            key_file.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                                   serialization.NoEncryption()))
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(str(cert_file), str(key_file))
        return context

    def write(self, path):
        Path(path).write_bytes(self.cert.public_bytes(serialization.Encoding.PEM))


class SamsungService:
    """Fake https://svdca.samsungqbe.com over HTTP (or HTTPS with a certificate of `tls_ca`).

    Like the real service it checks the token (401 with a JSON error), answers errors as JSON and puts
    the DUIDs of the request into the distributor certificate itself, instead of copying the CSR's extensions.
    """

    def __init__(self, ca_dir, tls_ca=None):
        self.author_ca = TestCA("Test Samsung VD Author CA")
        self.distributor_ca = TestCA("Test VD DEVELOPER Public CA Class")
        self.author_ca.write(Path(ca_dir) / "vd_tizen_dev_author_ca.cer")
        self.distributor_ca.write(Path(ca_dir) / "vd_tizen_dev_public2.crt")

        self.requests = []
        self.status = 200
        self.author_days = 365
        self.wrong_issuer = False
        self.drop_duids = set()  # DUIDs left out of the distributor certificate
        self.profile = DEVICE_PROFILE  # the answer of /apis/v1/distributors
        self.truncate = set()  # paths whose answer breaks off after a few bytes

        service = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                message = email.message_from_bytes(
                    b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body,
                    policy=email.policy.HTTP)
                fields, files = {}, {}
                for part in message.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    file_name = part.get_param("filename", header="content-disposition")
                    if file_name:
                        files[name] = (file_name, part.get_content_type(), part.get_payload(decode=True))
                    else:
                        fields[name] = part.get_payload(decode=True).decode()
                service.requests.append((self.path, fields, files))

                if service.status != 200:
                    self._error(service.status, "REQUEST_REFUSED", "refused")
                    return

                if fields.get("access_token") != TOKEN["access_token"] or fields.get("user_id") != TOKEN["userId"]:
                    self._error(401, "UNAUTHORIZED", "Invalid access token")
                    return

                csr = x509.load_pem_x509_csr(files["csr"][2])

                if self.path == "/apis/v3/authors":
                    ca = TestCA("Somebody else") if service.wrong_issuer else service.author_ca
                    self._send(200, ca.issue(csr, days=service.author_days, extensions=[]))
                elif self.path == "/apis/v1/distributors":
                    self._send(200, service.profile)
                elif self.path == "/apis/v3/distributors":
                    self._send(200, service.distributor_ca.issue(csr, extensions=[service.device_names(csr)]))
                else:
                    self._error(404, "NOT_FOUND", "Not found")

            def _error(self, code, name, message):
                self._send(code, json.dumps({"error": {"code": name, "message": message}}), "application/json")

            def _send(self, code, text, content_type="text/plain"):
                data = text.encode()
                self.send_response(code)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if self.path in service.truncate:
                    self.wfile.write(data[:10])
                    self.close_connection = True
                    return
                self.wfile.write(data)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        if tls_ca is not None:
            self.server.socket = tls_ca.server_context().wrap_socket(self.server.socket, server_side=True)
        self.url = "{}://127.0.0.1:{}".format("https" if tls_ca else "http", self.server.server_address[1])
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def device_names(self, csr):
        """The names of the distributor certificate: the package and the requested DUIDs except the dropped."""
        try:
            requested = csr.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
            uris = requested.get_values_for_type(x509.UniformResourceIdentifier)
        except x509.ExtensionNotFound:
            uris = []
        duids = [u[len(DEVICE_URI_PREFIX):] for u in uris if u.startswith(DEVICE_URI_PREFIX)]
        names = [PACKAGE_URI] + [DEVICE_URI_PREFIX + d for d in duids if d not in self.drop_duids]
        return x509.SubjectAlternativeName([x509.UniformResourceIdentifier(u) for u in names])

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class FakeSdbd:
    """A TV's sdbd answering `capability:` and `shell:` (adb framing, Samsung's version)."""

    HEADER = struct.Struct("<6I")

    def __init__(self, capability="secure_protocol:enabled\nproduct_version:2.0\n", outputs=None, auth=False,
                 refuse=False):
        self.capability = capability
        self.outputs = outputs if outputs is not None else {"0 getduid": "ABCDEF123456\n"}
        self.auth = auth
        self.refuse = refuse
        self.received = []

        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(1)
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self._serve, daemon=True).start()

    def close(self):
        self.sock.close()

    def _packet(self, command, arg0, arg1, payload=b""):
        return self.HEADER.pack(command, arg0, arg1, len(payload), sum(payload) & 0xFFFFFFFF,
                                command ^ 0xFFFFFFFF) + payload

    def _read(self, conn):
        header = b""
        while len(header) < 24:
            chunk = conn.recv(24 - len(header))
            if not chunk:
                return None
            header += chunk
        fields = self.HEADER.unpack(header)
        payload = b""
        while len(payload) < fields[3]:
            payload += conn.recv(fields[3] - len(payload))
        self.received.append(fields + (payload,))
        return fields, payload

    def _serve(self):
        try:
            conn, _ = self.sock.accept()
        except OSError:
            return

        with conn:
            if self._read(conn) is None:
                return
            if self.auth:
                conn.sendall(self._packet(0x48545541, 1, 0, b"x" * 20))
                return
            conn.sendall(self._packet(0x4E584E43, 0x00100000, 4096, b"device::\0"))

            remote_id = 100
            while True:
                packet = self._read(conn)
                if packet is None:
                    return
                (command, arg0, _, _, _, _), payload = packet
                if command != 0x4E45504F:  # OPEN
                    continue

                service = payload.rstrip(b"\0").decode()
                remote_id += 1

                if self.refuse:
                    conn.sendall(self._packet(0x45534C43, 0, arg0))
                    continue

                if service == "capability:":
                    text = self.capability.encode()
                    data = struct.pack("<H", len(text)) + text
                elif service.startswith("shell:"):
                    data = self.outputs.get(service[6:], "").encode()
                else:
                    data = b""

                conn.sendall(self._packet(0x59414B4F, remote_id, arg0))  # OKAY
                if data:
                    conn.sendall(self._packet(0x45545257, remote_id, arg0, data))  # WRTE
                    self._read(conn)  # host's OKAY
                conn.sendall(self._packet(0x45534C43, remote_id, arg0))  # CLSE
                self._read(conn)  # host's CLSE
