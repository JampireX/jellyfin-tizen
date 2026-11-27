"""End-to-end tests of samsung-certificate.py: a subprocess against a fake Samsung service and TV."""

import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "certificate" / "samsung-certificate.py"
sys.path.insert(0, str(Path(__file__).resolve().parent))

from cryptography import x509  # noqa: E402
from cryptography.hazmat.primitives.serialization import pkcs12  # noqa: E402

import fakes  # noqa: E402

PASSWORD = "Jellyf1n!"


class CliTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.ca_dir = self.tmp / "ca"
        self.ca_dir.mkdir()
        self.out = self.tmp / "certs"
        self.service = fakes.SamsungService(self.ca_dir)
        self.addCleanup(self.service.close)
        self.logins = 0

    def run_tool(self, *args, password=PASSWORD, login=True, token=None):
        env = dict(os.environ, JELLYFIN_TIZEN_SAMSUNG_CA_URL=self.service.url,
                   JELLYFIN_TIZEN_SAMSUNG_CA_DIR=str(self.ca_dir))
        env.pop("TIZEN_CERT_PASSWORD", None)
        if password is not None:
            env["TIZEN_CERT_PASSWORD"] = password

        proc = subprocess.Popen([sys.executable, str(SCRIPT), "--no-browser", "--out", str(self.out)] + list(args),
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env=env, text=True)
        lines = []

        def read():
            for line in proc.stderr:
                lines.append(line)
                match = re.search(r"redirect_uri=([^&\s]+)", line)
                if match and login:
                    self.logins += 1
                    callback = urllib.parse.unquote(match.group(1)).replace("localhost", "127.0.0.1")
                    code = json.dumps(token or fakes.TOKEN)
                    data = ("code=" + urllib.parse.quote(code, safe="")).encode()
                    try:
                        urllib.request.urlopen(urllib.request.Request(callback, data=data), timeout=10).read()
                    except urllib.error.HTTPError as err:
                        self.callback_status = err.code

        reader = threading.Thread(target=read)
        reader.start()
        try:
            proc.wait(timeout=60)
        finally:
            if proc.poll() is None:
                proc.kill()
            reader.join(10)
            proc.stdout.close()
            proc.stderr.close()

        return proc.returncode, "".join(lines)

    def keystore(self, name, password=PASSWORD):
        return pkcs12.load_key_and_certificates((self.out / name).read_bytes(), password.encode())

    def test_creates_author_and_distributor(self):
        code, output = self.run_tool("--duid", "tv1-duid", "--name", "My Name")
        self.assertEqual(code, 0, output)

        files = sorted(p.name for p in self.out.iterdir())
        self.assertEqual(files, ["author.crt", "author.p12", "device-profile.xml", "distributor.crt",
                                 "distributor.p12", "passwords.env"])

        key, cert, cas = self.keystore("author.p12")
        self.assertEqual(cert.subject.rfc4514_string(), "CN=My Name")
        self.assertEqual(cas, [self.service.author_ca.cert], "the issuer is in the keystore")
        self.assertEqual(cert.public_key().public_numbers(), key.public_key().public_numbers())

        key, cert, cas = self.keystore("distributor.p12")
        self.assertEqual(cas, [self.service.distributor_ca.cert])
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        self.assertEqual(san.get_values_for_type(x509.UniformResourceIdentifier),
                         ["URN:tizen:packageid=", "URN:tizen:deviceid=TV1-DUID"])

        self.assertEqual((self.out / "device-profile.xml").read_text(), fakes.DEVICE_PROFILE)
        self.assertEqual((self.out / "passwords.env").read_text(), "CERT_PASSWORD={}\n".format(PASSWORD))
        self.assertEqual(x509.load_pem_x509_certificate((self.out / "author.crt").read_bytes()), self.keystore("author.p12")[1])

        if os.name == "posix":
            for name in ["author.p12", "distributor.p12", "passwords.env"]:
                self.assertEqual(stat.S_IMODE((self.out / name).stat().st_mode), 0o600, name)

        self.assertEqual([r[0] for r in self.service.requests],
                         ["/apis/v3/authors", "/apis/v1/distributors", "/apis/v3/distributors"])
        self.assertEqual(self.logins, 1)
        self.assertIn("Logged in as user@example.com", output)
        self.assertIn("TVs: TV1-DUID", output)
        self.assertNotIn(PASSWORD, output, "the password is not printed")
        self.assertNotIn("token-123", output, "the token is not printed")

    def test_adding_a_tv_keeps_the_author_and_the_old_duids(self):
        self.assertEqual(self.run_tool("--duid", "TV1")[0], 0)
        author = (self.out / "author.p12").read_bytes()
        self.service.requests.clear()

        code, output = self.run_tool("--duid", "TV2")
        self.assertEqual(code, 0, output)

        self.assertEqual((self.out / "author.p12").read_bytes(), author, "the author keystore is untouched")
        self.assertEqual([r[0] for r in self.service.requests], ["/apis/v1/distributors", "/apis/v3/distributors"])
        cert = self.keystore("distributor.p12")[1]
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        self.assertEqual(san.get_values_for_type(x509.UniformResourceIdentifier),
                         ["URN:tizen:packageid=", "URN:tizen:deviceid=TV1", "URN:tizen:deviceid=TV2"])

    def test_wrong_password_for_the_existing_author(self):
        self.assertEqual(self.run_tool("--duid", "TV1")[0], 0)
        before = {p.name: p.read_bytes() for p in self.out.iterdir()}
        self.service.requests.clear()

        code, output = self.run_tool("--duid", "TV2", password="Other1234")
        self.assertEqual(code, 1)
        self.assertIn("Wrong password", output)
        self.assertEqual(self.service.requests, [], "nothing is requested")
        self.assertEqual(self.logins, 1, "no second login")
        self.assertEqual({p.name: p.read_bytes() for p in self.out.iterdir()}, before, "nothing changed")

    def test_new_author_replaces_and_keeps_a_backup(self):
        self.assertEqual(self.run_tool("--duid", "TV1")[0], 0)
        old = (self.out / "author.p12").read_bytes()

        code, output = self.run_tool("--new-author", password="NewPassw0rd")
        self.assertEqual(code, 0, output)
        self.assertEqual((self.out / "author.p12.old").read_bytes(), old)
        self.assertNotEqual((self.out / "author.p12").read_bytes(), old)
        self.keystore("author.p12", "NewPassw0rd")
        self.assertEqual(keys_of(self.keystore("distributor.p12", "NewPassw0rd")[1]), ["TV1"])

    def test_weak_password_is_rejected_before_login(self):
        for password in ["short1A", "alllowercase1", "ALLUPPER123", "NoDigitsHere", "With space1A", "Пароль123a"]:
            code, output = self.run_tool("--duid", "TV1", password=password)
            self.assertEqual(code, 1, password)
            self.assertIn("password", output.lower())
        self.assertEqual(self.logins, 0)
        self.assertFalse(self.out.exists() and any(self.out.iterdir()))

    def test_password_is_required_without_a_terminal(self):
        code, output = self.run_tool("--duid", "TV1", password=None)
        self.assertEqual(code, 1)
        self.assertIn("TIZEN_CERT_PASSWORD", output)

    def test_no_tv_given(self):
        code, output = self.run_tool()
        self.assertEqual(code, 1)
        self.assertIn("No TV given", output)
        self.assertEqual(self.logins, 0)

    def test_invalid_duid(self):
        code, output = self.run_tool("--duid", "bad duid")
        self.assertEqual(code, 1)
        self.assertIn("Invalid DUID", output)

    def test_duid_from_the_tv(self):
        tv = fakes.FakeSdbd(outputs={"0 getduid": "TVDUID42\n"})
        self.addCleanup(tv.close)
        env_port = str(tv.port)

        # The port of a real TV is 26101; point the tool at the fake through the sdb module default
        code, output = self.run_tool_with_sdb_port(env_port, "--tv", "127.0.0.1")
        self.assertEqual(code, 0, output)
        self.assertIn("TVDUID42", output)
        self.assertEqual(keys_of(self.keystore("distributor.p12")[1]), ["TVDUID42"])

    def run_tool_with_sdb_port(self, port, *args):
        wrapper = self.tmp / "run.py"
        wrapper.write_text(
            "import runpy, sys\n"
            "sys.path.insert(0, {!r})\n"
            "import samsung_certificate.sdb as sdb\n"
            "sdb.PORT = {}\n"
            "sdb.read_duid.__defaults__ = (sdb.PORT, 5)\n"
            "sys.argv = [{!r}] + sys.argv[1:]\n"
            "runpy.run_path({!r}, run_name='__main__')\n".format(
                str(SCRIPT.parent), int(port), str(SCRIPT), str(SCRIPT)))
        global_script = SCRIPT
        try:
            globals()["SCRIPT"] = wrapper
            return self.run_tool(*args)
        finally:
            globals()["SCRIPT"] = global_script

    def test_samsung_error_leaves_no_files(self):
        self.service.status = 403
        code, output = self.run_tool("--duid", "TV1")
        self.assertEqual(code, 1)
        self.assertIn("too many requests", output)
        self.assertEqual(sorted(p.name for p in self.out.iterdir()), [])

    def test_certificate_from_another_ca_is_rejected(self):
        self.service.wrong_issuer = True
        code, output = self.run_tool("--duid", "TV1")
        self.assertEqual(code, 1)
        self.assertIn("unexpected CA", output)
        self.assertEqual(sorted(p.name for p in self.out.iterdir()), [])

    def test_expired_author_requires_a_new_one(self):
        self.service.author_days = -1
        self.assertEqual(self.run_tool("--duid", "TV1")[0], 0)

        code, output = self.run_tool("--duid", "TV2")
        self.assertEqual(code, 1)
        self.assertIn("--new-author", output)

    def test_bad_login_answer(self):
        code, output = self.run_tool("--duid", "TV1", token={"error": "denied"})
        self.assertEqual(code, 1)
        self.assertIn("Unexpected login answer", output)
        self.assertEqual(self.callback_status, 400, "the browser gets an error page")
        self.assertEqual(self.service.requests, [])


class DependencyTest(unittest.TestCase):
    """The script names the Python that runs it, so that the package is installed into the right one."""

    def run_with_fake_cryptography(self, init):
        with tempfile.TemporaryDirectory() as tmp:
            package = Path(tmp) / "cryptography"
            package.mkdir()
            (package / "__init__.py").write_text(init)
            env = dict(os.environ, PYTHONPATH=tmp)
            return subprocess.run([sys.executable, str(SCRIPT), "--help"], env=env, capture_output=True, text=True)

    def test_missing_package(self):
        r = self.run_with_fake_cryptography("raise ImportError('missing')")
        self.assertEqual(r.returncode, 1)
        self.assertIn("The 'cryptography' package is required", r.stderr)
        self.assertIn('"{}" -m pip install cryptography'.format(sys.executable), r.stderr)

    def test_old_package(self):
        r = self.run_with_fake_cryptography("__version__ = '39.0.2'")
        self.assertEqual(r.returncode, 1)
        self.assertIn("cryptography 40 or newer is required (found 39.0.2)", r.stderr)
        self.assertIn('"{}" -m pip install --upgrade cryptography'.format(sys.executable), r.stderr)

    def test_shebang_is_not_env(self):
        # `py script.py` on Windows follows `/usr/bin/env python3` to PATH and may run another Python
        self.assertEqual(SCRIPT.read_text().splitlines()[0], "#!/usr/bin/python3")


def keys_of(cert):
    san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    prefix = "URN:tizen:deviceid="
    return [u[len(prefix):] for u in san.get_values_for_type(x509.UniformResourceIdentifier) if u.startswith(prefix)]


if __name__ == "__main__":
    unittest.main()
