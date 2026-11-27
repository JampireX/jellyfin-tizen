#!/usr/bin/python3
"""Create a Samsung certificate for Jellyfin Tizen. See README.md, or run with --help."""

# The shebang is `/usr/bin/python3`, not `/usr/bin/env python3`: for the latter the Windows `py` launcher
# searches PATH for `python3` and may run another Python than the one `py -m pip` installs packages into.

import os
import sys

if sys.version_info < (3, 8):
    sys.exit("Python 3.8 or newer is required")


def _pip_refused():
    """True if pip can't install into this Python: no pip, or PEP 668 (Debian 12, Ubuntu 23.04+, Homebrew)."""
    forced = os.environ.get("JELLYFIN_TIZEN_PIP_REFUSED")  # for tests only
    if forced is not None:
        return forced == "1"

    if os.name == "nt" or sys.prefix != getattr(sys, "base_prefix", sys.prefix):
        return False  # Windows, or a virtual environment

    import importlib.util
    import sysconfig

    marker = os.path.join(sysconfig.get_path("stdlib") or "", "EXTERNALLY-MANAGED")
    return os.path.isfile(marker) or importlib.util.find_spec("pip") is None


def _install_hint(upgrade=False):
    here = "This Python ({}, {}.{}) runs the script.".format(sys.executable, sys.version_info[0], sys.version_info[1])

    if not _pip_refused():
        command = '"{}" -m pip install {}cryptography'.format(sys.executable, "--upgrade " if upgrade else "")
        return "{} Install it there:\n  {}".format(here, command)

    # pip would fail with "externally-managed-environment", and the distribution's package is often too old
    import importlib.util
    import shlex

    venv = "~/jellyfin-tizen-venv"
    lines = [here + " It doesn't let pip install packages: use a virtual environment."]
    if importlib.util.find_spec("ensurepip") is None:
        lines.append("First install venv (Debian/Ubuntu: sudo apt install python3-venv), then:")
    lines += ["  {} -m venv {}".format(shlex.quote(sys.executable), venv),
              "  {}/bin/python -m pip install cryptography".format(venv),
              "  {}/bin/python {} ...".format(venv, shlex.quote(os.path.abspath(__file__)))]
    return "\n".join(lines)


try:
    import cryptography
except ImportError:
    sys.exit("The 'cryptography' package is required. " + _install_hint())

try:
    _major = int(cryptography.__version__.split(".")[0])
except (AttributeError, ValueError):
    _major = 0

if _major < 40:
    sys.exit("cryptography 40 or newer is required (found {}). ".format(getattr(cryptography, "__version__", "?"))
             + _install_hint(upgrade=True))

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from samsung_certificate.cli import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())
