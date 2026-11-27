"""Keys, certificate requests, issued certificates and PKCS#12 keystores."""

import datetime
import os
from pathlib import Path

from cryptography import x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import NameOID

from . import CertificateToolError

AUTHOR_CA = "vd_tizen_dev_author_ca.cer"
DISTRIBUTOR_CA = "vd_tizen_dev_public2.crt"

# Fingerprints of the bundled Samsung CA certificates (see samsung-ca/README.md)
_CA_SHA256 = {
    AUTHOR_CA: "5079196a1c32872a8bce74523fc12ad3557e2d87c56fafba7c6d09dced13b710",
    DISTRIBUTOR_CA: "bf18859eb024cc1d63f008dcddd643077b0de53e958f35993ff0088d1a1d31ae",
}

_DEFAULT_CA_DIR = Path(__file__).resolve().parent.parent / "samsung-ca"

PACKAGE_URI = "URN:tizen:packageid="
DEVICE_URI_PREFIX = "URN:tizen:deviceid="


def new_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _request(key, name, extensions=()):
    builder = x509.CertificateSigningRequestBuilder().subject_name(name)
    for extension in extensions:
        builder = builder.add_extension(extension, critical=False)
    return builder.sign(key, hashes.SHA512()).public_bytes(serialization.Encoding.PEM).decode()


def author_request(key, name):
    """CSR for an author certificate: CN=<name>, SHA-512."""
    return _request(key, x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)]))


def distributor_request(key, duid_list):
    """CSR for a distributor certificate: CN=TizenSDK, the DUIDs as URN subject alternative names."""
    names = [x509.UniformResourceIdentifier(PACKAGE_URI)]
    names += [x509.UniformResourceIdentifier(DEVICE_URI_PREFIX + duid) for duid in duid_list]
    return _request(key, x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "TizenSDK")]),
                    [x509.SubjectAlternativeName(names)])


def load_ca(file_name):
    """Load a bundled Samsung CA certificate, checking its fingerprint."""
    override = os.environ.get("JELLYFIN_TIZEN_SAMSUNG_CA_DIR")  # for tests only
    path = Path(override or _DEFAULT_CA_DIR) / file_name

    try:
        ca = x509.load_pem_x509_certificate(path.read_bytes())
    except (OSError, ValueError) as err:
        raise CertificateToolError("Can't read Samsung CA certificate {}: {}".format(path, err))

    if not override and ca.fingerprint(hashes.SHA256()).hex() != _CA_SHA256[file_name]:
        raise CertificateToolError("Samsung CA certificate {} is modified (fingerprint mismatch)".format(path))

    return ca


def check_issued(pem, key, ca, what):
    """Parse a certificate issued by Samsung and check it belongs to `key` and is signed by `ca`."""
    try:
        cert = x509.load_pem_x509_certificate(pem.strip().encode())
    except ValueError:
        raise CertificateToolError("Samsung answered without a {} certificate: {}".format(what, pem.strip()[:300]))

    if cert.public_key().public_numbers() != key.public_key().public_numbers():
        raise CertificateToolError("The {} certificate from Samsung is for another key".format(what))

    try:
        cert.verify_directly_issued_by(ca)
    except (ValueError, TypeError, InvalidSignature):
        issuer = cert.issuer.rfc4514_string()
        raise CertificateToolError("The {} certificate is issued by an unexpected CA: {}".format(what, issuer))

    return cert


def keystore(friendly_name, key, cert, ca, password):
    """A PKCS#12 keystore with the key, the certificate and its CA.

    PBE-SHA1-3DES and a SHA-1 MAC: the Java of the Tizen CLI can't read the AES (PBES2) keystores
    that modern OpenSSL writes by default. Samsung's own tool does the same.
    """
    encryption = (
        serialization.PrivateFormat.PKCS12.encryption_builder()
        .kdf_rounds(2048)
        .key_cert_algorithm(pkcs12.PBES.PBESv1SHA1And3KeyTripleDESCBC)
        .hmac_hash(hashes.SHA1())
        .build(password.encode())
    )
    return pkcs12.serialize_key_and_certificates(friendly_name.encode(), key, cert, [ca], encryption)


def load_keystore(data, password):
    """Return (key, certificate) of a PKCS#12 keystore, or raise on a wrong password."""
    try:
        key, cert, _ = pkcs12.load_key_and_certificates(data, password.encode())
    except ValueError:
        raise CertificateToolError("Wrong password for the existing keystore")

    if key is None or cert is None:
        raise CertificateToolError("The existing keystore has no key or certificate")

    return key, cert


def cert_pem(cert):
    return cert.public_bytes(serialization.Encoding.PEM).decode()


def device_ids(cert):
    """DUIDs in the subject alternative names of a distributor certificate."""
    if cert is None:
        return []

    try:
        names = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        return []

    return [uri[len(DEVICE_URI_PREFIX):] for uri in names.get_values_for_type(x509.UniformResourceIdentifier)
            if uri.startswith(DEVICE_URI_PREFIX)]


def missing_devices(cert, duid_list):
    """The DUIDs of `duid_list` that are not in the distributor certificate."""
    issued = {duid.upper() for duid in device_ids(cert)}
    return [duid for duid in duid_list if duid.upper() not in issued]


def expires(cert):
    try:
        return cert.not_valid_after_utc
    except AttributeError:  # cryptography < 42
        return cert.not_valid_after


def expired(cert):
    end = expires(cert)
    if end.tzinfo is None:
        end = end.replace(tzinfo=datetime.timezone.utc)
    return end <= datetime.datetime.now(datetime.timezone.utc)


def load_cert(path):
    """A PEM certificate from a file, or None if it can't be read."""
    try:
        return x509.load_pem_x509_certificate(Path(path).read_bytes())
    except (OSError, ValueError):
        return None
