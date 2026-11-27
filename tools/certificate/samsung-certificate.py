#!/usr/bin/python3
"""Create a Samsung certificate for Jellyfin Tizen. See README.md, or run with --help."""

# The shebang is `/usr/bin/python3`, not `/usr/bin/env python3`: for the latter the Windows `py` launcher
# searches PATH for `python3` and may run another Python than the one `py -m pip` installs packages into.

import os
import sys

if sys.version_info < (3, 8):
    sys.exit("Python 3.8 or newer is required")


def _install_hint(upgrade=False):
    command = '"{}" -m pip install {}cryptography'.format(sys.executable, "--upgrade " if upgrade else "")
    return "This Python ({}, {}.{}) runs the script. Install it there:\n  {}".format(
        sys.executable, sys.version_info[0], sys.version_info[1], command)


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
