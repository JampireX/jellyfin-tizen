#!/usr/bin/env python3
"""Create a Samsung certificate for Jellyfin Tizen. See README.md, or run with --help."""

import os
import sys

if sys.version_info < (3, 8):
    sys.exit("Python 3.8 or newer is required")

try:
    import cryptography
except ImportError:
    sys.exit("The 'cryptography' package is required: python -m pip install cryptography")

if int(cryptography.__version__.split(".")[0]) < 40:
    sys.exit("cryptography 40 or newer is required: python -m pip install --upgrade cryptography")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from samsung_certificate.cli import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())
