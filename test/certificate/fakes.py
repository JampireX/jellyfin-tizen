"""Fakes for testing the certificate tool: Samsung's certificate service with test CAs, and a TV's sdbd."""

import datetime
import email
import email.policy
import http.server
import socket
import struct
import threading
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

TOKEN = {"access_token": "token-123", "userId": "user-42", "inputEmailID": "user@example.com"}
DEVICE_PROFILE = '<?xml version="1.0" encoding="UTF-8"?><profile><deviceid>TEST</deviceid></profile>'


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
                     .sign(self.key, hashes.SHA256()))

    def issue(self, csr, days=365, key=None):
        now = datetime.datetime.now(datetime.timezone.utc)
        builder = (x509.CertificateBuilder().subject_name(csr.subject).issuer_name(self.cert.subject)
                   .public_key(key.public_key() if key else csr.public_key()).serial_number(x509.random_serial_number())
                   .not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=days)))
        for extension in csr.extensions:
            builder = builder.add_extension(extension.value, extension.critical)
        return builder.sign(self.key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM).decode()

    def write(self, path):
        Path(path).write_bytes(self.cert.public_bytes(serialization.Encoding.PEM))


class SamsungService:
    """Fake https://svdca.samsungqbe.com over HTTP."""

    def __init__(self, ca_dir):
        self.author_ca = TestCA("Test Samsung VD Author CA")
        self.distributor_ca = TestCA("Test VD DEVELOPER Public CA Class")
        self.author_ca.write(Path(ca_dir) / "vd_tizen_dev_author_ca.cer")
        self.distributor_ca.write(Path(ca_dir) / "vd_tizen_dev_public2.crt")

        self.requests = []
        self.status = 200
        self.author_days = 365
        self.wrong_issuer = False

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
                    self._send(service.status, "refused")
                    return

                csr = x509.load_pem_x509_csr(files["csr"][2])

                if self.path == "/apis/v3/authors":
                    ca = TestCA("Somebody else") if service.wrong_issuer else service.author_ca
                    self._send(200, ca.issue(csr, days=service.author_days))
                elif self.path == "/apis/v1/distributors":
                    self._send(200, DEVICE_PROFILE)
                elif self.path == "/apis/v3/distributors":
                    self._send(200, service.distributor_ca.issue(csr))
                else:
                    self._send(404, "")

            def _send(self, code, text):
                data = text.encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:{}".format(self.server.server_address[1])
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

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
