"""A minimal sdb client: reads the DUID of a TV in Developer Mode over tcp/26101.

sdb is adb's wire protocol with Samsung's version number. Only the services needed here are used:
`capability:` (to choose the DUID command) and `shell:`. The TV accepts connections only from its
Host PC IP (Apps -> 12345 on the TV).
"""

import socket
import struct

from . import CertificateToolError
from . import duid as duids

PORT = 26101
VERSION = 0x00100000  # Samsung's, not adb's 0x01000000
MAX_PAYLOAD = 256 * 1024
TIMEOUT = 20

CNXN = 0x4E584E43
OPEN = 0x4E45504F
OKAY = 0x59414B4F
WRTE = 0x45545257
CLSE = 0x45534C43
AUTH = 0x48545541

_HEADER = struct.Struct("<6I")


def packet(command, arg0, arg1, payload=b""):
    checksum = sum(payload) & 0xFFFFFFFF
    return _HEADER.pack(command, arg0, arg1, len(payload), checksum, command ^ 0xFFFFFFFF) + payload


class Connection:
    def __init__(self, host, port=PORT, timeout=TIMEOUT):
        try:
            self._sock = socket.create_connection((host, port), timeout=timeout)
        except OSError as err:
            raise CertificateToolError(
                "Can't connect to the TV {}:{} ({}). Turn on Developer Mode and set Host PC IP "
                "to the IP of this computer (Apps -> 12345), then restart the TV.".format(host, port, err))

        self._next_id = 1

        try:
            self._handshake()
        except BaseException:
            self.close()
            raise

    def _handshake(self):
        self._send(CNXN, VERSION, MAX_PAYLOAD, b"host::\0")

        command, _, _, _ = self._read()

        if command == AUTH:
            raise CertificateToolError("The TV asked for adb-style key authentication, which is not supported")
        if command != CNXN:
            raise CertificateToolError("Unexpected answer from the TV to the handshake")

    def close(self):
        try:
            self._sock.close()
        except OSError:
            pass

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _send(self, command, arg0, arg1, payload=b""):
        try:
            self._sock.sendall(packet(command, arg0, arg1, payload))
        except socket.timeout:
            raise CertificateToolError("The TV didn't answer in time")
        except OSError as err:
            raise CertificateToolError("The TV closed the connection: {}".format(err))

    def _recv_exact(self, size):
        data = b""

        while len(data) < size:
            try:
                chunk = self._sock.recv(size - len(data))
            except socket.timeout:
                raise CertificateToolError("The TV didn't answer in time")
            except OSError as err:
                raise CertificateToolError("The TV closed the connection: {}".format(err))
            if not chunk:
                raise CertificateToolError("The TV closed the connection")
            data += chunk

        return data

    def _read(self):
        command, arg0, arg1, length, checksum, magic = _HEADER.unpack(self._recv_exact(_HEADER.size))

        if magic != command ^ 0xFFFFFFFF or length > MAX_PAYLOAD:
            raise CertificateToolError("Invalid data from the TV")

        payload = self._recv_exact(length) if length else b""
        return command, arg0, arg1, payload

    def service(self, name):
        """Open a service and return everything it writes until it closes."""
        local = self._next_id
        self._next_id += 1
        self._send(OPEN, local, 0, name.encode() + b"\0")

        remote = None
        output = b""

        while True:
            command, arg0, arg1, payload = self._read()

            if arg1 != local:
                continue  # another stream

            if command == OKAY:
                remote = arg0
            elif command == WRTE:
                output += payload
                self._send(OKAY, local, arg0)
            elif command == CLSE:
                if remote is None:
                    raise CertificateToolError("The TV refused the '{}' service".format(name.split(":")[0]))
                self._send(CLSE, local, arg0)
                return output

    def capability(self):
        data = self.service("capability:")
        # A uint16 little-endian byte count, then `key:value` lines
        if len(data) >= 2:
            size = struct.unpack("<H", data[:2])[0]
            if size <= len(data) - 2:
                data = data[2:2 + size]
        return duids.parse_capability(data.decode("utf-8", "replace"))

    def shell(self, command):
        return self.service("shell:" + command).decode("utf-8", "replace")


def read_duid(host, port=PORT, timeout=TIMEOUT):
    """Read the DUID of the TV at `host`."""
    with Connection(host, port, timeout) as conn:
        command = duids.command_for(conn.capability())
        return duids.from_output(conn.shell(command))
