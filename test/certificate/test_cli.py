"""End-to-end tests of samsung-certificate.py: a subprocess against a fake Samsung service and TV."""

import json
import os
import re
import shutil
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
# What the README used to list for the NAS: no distributor.crt
OLD_NAS_FILES = ["author.p12", "distributor.p12", "device-profile.xml", "passwords.env"]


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

    def run_tool(self, *args, password=PASSWORD, login=True, token=None, out=None, cwd=None, prelude=None):
        """Run the script; `prelude` is Python code run in its process first (e.g. to patch a module)."""
        env = dict(os.environ, JELLYFIN_TIZEN_SAMSUNG_CA_URL=self.service.url,
                   JELLYFIN_TIZEN_SAMSUNG_CA_DIR=str(self.ca_dir))
        env.pop("TIZEN_CERT_PASSWORD", None)
        if password is not None:
            env["TIZEN_CERT_PASSWORD"] = password

        script = SCRIPT
        if prelude:
            script = self.tmp / "run.py"
            script.write_text(
                "import runpy, sys\n"
                "sys.path.insert(0, {!r})\n"
                "{}\n"
                "sys.argv = [{!r}] + sys.argv[1:]\n"
                "runpy.run_path({!r}, run_name='__main__')\n".format(str(SCRIPT.parent), prelude, str(SCRIPT),
                                                                       str(SCRIPT)))

        out = self.out if out is None else out
        proc = subprocess.Popen([sys.executable, str(script), "--no-browser", "--out", str(out)] + list(args),
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env=env, text=True, cwd=cwd)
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

    def keystore(self, name, password=PASSWORD, out=None):
        return pkcs12.load_key_and_certificates(((out or self.out) / name).read_bytes(), password.encode())

    def snapshot(self, out=None):
        return {p.name: p.read_bytes() for p in (out or self.out).iterdir()}

    def copy(self, names, to):
        to.mkdir()
        for name in names:
            shutil.copy2(str(self.out / name), str(to / name))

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
        self.assertIn("Copy author.p12, distributor.p12, distributor.crt, device-profile.xml, passwords.env to", output)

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
        for password in ["short1A", "alllowercase1", "ALLUPPER123", "NoDigitsHere", "With space1A", "Пароль123a",
                         "Jellyf1n="]:
            code, output = self.run_tool("--duid", "TV1", password=password)
            self.assertEqual(code, 1, password)
            self.assertIn("password", output.lower())
        self.assertEqual(self.logins, 0)
        self.assertFalse(self.out.exists() and any(self.out.iterdir()))

    def test_password_ending_with_equals_is_rejected(self):
        # The NAS updater used to read "CERT_PASSWORD=Jellyf1n=" as "Jellyf1n"
        code, output = self.run_tool("--duid", "TV1", password="Jellyf1n==")
        self.assertEqual(code, 1)
        self.assertIn("must not end with '='", output)
        self.assertEqual(self.logins, 0)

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
        prelude = ("import samsung_certificate.sdb as sdb\n"
                   "sdb.PORT = {}\n"
                   "sdb.read_duid.__defaults__ = (sdb.PORT, 5)".format(int(env_port)))
        code, output = self.run_tool("--tv", "127.0.0.1", prelude=prelude)
        self.assertEqual(code, 0, output)
        self.assertIn("TVDUID42", output)
        self.assertEqual(keys_of(self.keystore("distributor.p12")[1]), ["TVDUID42"])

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

    def test_adding_a_tv_with_the_files_from_the_nas(self):
        # The folder is gone; the files copied back from the NAS have no distributor.crt
        self.assertEqual(self.run_tool("--duid", "TV1")[0], 0)
        nas = self.tmp / "from-nas"
        self.copy(OLD_NAS_FILES, nas)
        author = (nas / "author.p12").read_bytes()

        code, output = self.run_tool("--duid", "TV2", out=nas)
        self.assertEqual(code, 0, output)
        self.assertEqual(keys_of(self.keystore("distributor.p12", out=nas)[1]), ["TV1", "TV2"])
        self.assertIn("TVs in the existing distributor.p12: TV1", output)
        self.assertEqual((nas / "author.p12").read_bytes(), author, "the author keystore is untouched")
        self.assertNotIn("NEW author", output)
        self.assertTrue((nas / "distributor.crt").exists())

    def test_a_new_author_is_announced_with_the_absolute_path(self):
        # E.g. the repository downloaded again: the default folder is relative to the current one, and empty
        code, output = self.run_tool("--duid", "TV2", out="jellyfin-tizen-certs", cwd=str(self.tmp))
        self.assertEqual(code, 0, output)
        folder = os.path.join(str(self.tmp), "jellyfin-tizen-certs")
        self.assertIn("No author.p12 in {}: a NEW author certificate is created there.".format(folder), output)
        self.assertIn("must then be reinstalled once", output)
        self.assertLess(output.index("NEW author"), output.index("redirect_uri"), "said before the login")
        self.assertIn("Done: {}".format(folder), output)
        self.assertTrue(os.path.isfile(os.path.join(folder, "author.p12")))

    def test_author_without_distributor_warns_that_the_tvs_are_unknown(self):
        self.assertEqual(self.run_tool("--duid", "TV1")[0], 0)
        partial = self.tmp / "partial"
        self.copy(["author.p12", "passwords.env"], partial)

        code, output = self.run_tool("--duid", "TV2", out=partial)
        self.assertEqual(code, 0, output)
        self.assertIn("WARNING: No distributor.crt or distributor.p12 in {}: the TVs of the existing certificate "
                      "are unknown".format(partial), output)
        self.assertIn("Keeping the author certificate", output)
        self.assertEqual(keys_of(self.keystore("distributor.p12", out=partial)[1]), ["TV2"])

    def test_distributor_that_doesnt_open_stops_before_the_login(self):
        self.assertEqual(self.run_tool("--duid", "TV1")[0], 0)
        other = self.tmp / "other"
        self.assertEqual(self.run_tool("--duid", "TV9", out=other, password="0therPassword")[0], 0)
        mixed = self.tmp / "mixed"
        self.copy(["author.p12"], mixed)
        shutil.copy2(str(other / "distributor.p12"), str(mixed / "distributor.p12"))
        before, logins = self.snapshot(mixed), self.logins

        code, output = self.run_tool("--duid", "TV2", out=mixed)
        self.assertEqual(code, 1)
        self.assertIn("distributor.p12 in {} doesn't open with this password, so the TVs in it are unknown"
                      .format(mixed), output)
        self.assertEqual(self.logins, logins, "no login")
        self.assertEqual(self.snapshot(mixed), before, "nothing changed")

    def test_new_author_keeps_the_tvs_of_the_crt(self):
        # --new-author with a new password: distributor.p12 doesn't open with it, distributor.crt tells the TVs
        self.assertEqual(self.run_tool("--duid", "TV1", "--duid", "TV2")[0], 0)
        code, output = self.run_tool("--new-author", password="NewPassw0rd")
        self.assertEqual(code, 0, output)
        self.assertIn("Replacing the author certificate", output)
        self.assertEqual(keys_of(self.keystore("distributor.p12", "NewPassw0rd")[1]), ["TV1", "TV2"])

    def test_out_is_a_file(self):
        self.out.write_text("not a folder")
        code, output = self.run_tool("--duid", "TV1")
        self.assertEqual(code, 1)
        self.assertIn("--out {} is a file, not a folder".format(self.out), output)
        self.assertNotIn("Traceback", output)
        self.assertEqual(self.logins, 0)

    def test_invalid_author_name(self):
        for name in ["", "x" * 65, "Я" * 33]:
            code, output = self.run_tool("--duid", "TV1", "--name", name)
            self.assertEqual(code, 1, name)
            self.assertIn("The author name (--name) needs 1 to 64 characters", output)
            self.assertNotIn("Traceback", output)
        self.assertEqual(self.logins, 0)

        code, output = self.run_tool("--duid", "TV1", "--name", "Я" * 32)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.keystore("author.p12")[1].subject.rfc4514_string(), "CN=" + "Я" * 32)

    def test_broken_answer_is_an_error_without_files(self):
        self.service.truncate = {"/apis/v3/distributors"}
        code, output = self.run_tool("--duid", "TV1")
        self.assertEqual(code, 1)
        self.assertIn("Broken answer from Samsung to /apis/v3/distributors", output)
        self.assertNotIn("Traceback", output)
        self.assertEqual(self.snapshot(), {})

    def test_failed_rename_leaves_the_previous_set(self):
        # --new-author with a new password, and distributor.p12 open in another program (WinError 32):
        # it can be neither renamed nor replaced
        self.assertEqual(self.run_tool("--duid", "TV1")[0], 0)
        before = self.snapshot()
        prelude = ("import os\n"
                   "_replace = os.replace\n"
                   "def replace(src, dst):\n"
                   "    if 'distributor.p12' in (os.path.basename(src), os.path.basename(dst)):\n"
                   "        raise PermissionError(13, 'The file is used by another process (test)', src)\n"
                   "    return _replace(src, dst)\n"
                   "os.replace = replace")

        code, output = self.run_tool("--new-author", password="NewPassw0rd", prelude=prelude)
        self.assertEqual(code, 1, output)
        self.assertIn("The file is used by another process (test)", output)
        self.assertIn("Nothing was changed", output)
        self.assertNotIn("Traceback", output)
        self.assertEqual(self.snapshot(), before, "the old author.p12 and passwords.env, no .tmp or .previous files")

    def test_tv_left_out_by_samsung_is_an_error(self):
        self.service.drop_duids = {"TV2"}
        code, output = self.run_tool("--duid", "TV1", "--duid", "TV2")
        self.assertEqual(code, 1)
        self.assertIn("The distributor certificate from Samsung lacks the TVs TV2: nothing was written", output)
        self.assertEqual(self.snapshot(), {})

    def test_device_profile_that_isnt_xml_is_an_error(self):
        self.service.profile = '{"error": {"code": "E2", "message": "No profile"}}'
        code, output = self.run_tool("--duid", "TV1")
        self.assertEqual(code, 1)
        self.assertIn("without a device profile", output)
        self.assertEqual(self.snapshot(), {})

    def test_rejected_token(self):
        code, output = self.run_tool("--duid", "TV1", token={"access_token": "expired", "userId": "user-42"})
        self.assertEqual(code, 1)
        self.assertIn("Samsung didn't accept the login (HTTP 401: UNAUTHORIZED: Invalid access token)", output)
        self.assertEqual(self.snapshot(), {})

    def test_bad_login_answer(self):
        code, output = self.run_tool("--duid", "TV1", token={"error": "denied"})
        self.assertEqual(code, 1)
        self.assertIn("Unexpected login answer", output)
        self.assertEqual(self.callback_status, 400, "the browser gets an error page")
        self.assertEqual(self.service.requests, [])


class DependencyTest(unittest.TestCase):
    """The script names the Python that runs it, so that the package is installed into the right one."""

    def run_with_fake_cryptography(self, init, pip_refused="0"):
        with tempfile.TemporaryDirectory() as tmp:
            package = Path(tmp) / "cryptography"
            package.mkdir()
            (package / "__init__.py").write_text(init)
            env = dict(os.environ, PYTHONPATH=tmp, JELLYFIN_TIZEN_PIP_REFUSED=pip_refused)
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

    def test_externally_managed_python_gets_a_venv(self):
        # pip into the system Python fails there (externally-managed-environment), and the package of the
        # distribution is too old: the hint is a virtual environment, not a pip command that fails
        for init in ["raise ImportError('missing')", "__version__ = '38.0.4'"]:
            r = self.run_with_fake_cryptography(init, pip_refused="1")
            self.assertEqual(r.returncode, 1)
            self.assertIn(" -m venv ~/jellyfin-tizen-venv\n", r.stderr)
            self.assertIn("~/jellyfin-tizen-venv/bin/python -m pip install cryptography\n", r.stderr)
            self.assertIn("~/jellyfin-tizen-venv/bin/python {} ...".format(SCRIPT), r.stderr)
            self.assertNotIn('"{}" -m pip'.format(sys.executable), r.stderr)

    def test_shebang_is_not_env(self):
        # `py script.py` on Windows follows `/usr/bin/env python3` to PATH and may run another Python
        self.assertEqual(SCRIPT.read_text().splitlines()[0], "#!/usr/bin/python3")


def keys_of(cert):
    san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    prefix = "URN:tizen:deviceid="
    return [u[len(prefix):] for u in san.get_values_for_type(x509.UniformResourceIdentifier) if u.startswith(prefix)]


if __name__ == "__main__":
    unittest.main()
