"""Create Samsung TV developer certificates (author + distributor) without Tizen Studio.

The flow follows Samsung's own Apache-2.0 tooling (Samsung/tizen-agent-skills, samsung-*.js):
Samsung Account login in the browser, certificate requests signed by Samsung's service,
PKCS#12 keystores readable by the Tizen CLI.
"""


class CertificateToolError(Exception):
    """An error with a message for the user."""
