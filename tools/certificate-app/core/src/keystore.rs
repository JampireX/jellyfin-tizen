//! PKCS#12 keystores readable by the Java of the Tizen CLI.
//!
//! Written with the same structure as the Python tool (`cryptography` with PBESv1SHA1And3KeyTripleDESCBC):
//! an encrypted SafeContents with the certificate (friendlyName + localKeyId) and its CA (no attributes),
//! then a plain SafeContents with the shrouded key (friendlyName + localKeyId), PBE-SHA1-3DES with
//! 2048 iterations for both, an HMAC-SHA1 MAC with 2048 iterations. The Java of the Tizen CLI can't read
//! the PBES2/AES keystores that modern tools write by default.
//!
//! Reading uses `p12-keystore`, which also understands legacy RC2 and PBES2 keystores.

use cbc::cipher::{BlockModeEncrypt, KeyIvInit, block_padding::Pkcs7};
use cms::content_info::{CmsVersion, ContentInfo};
use cms::encrypted_data::EncryptedData;
use cms::enveloped_data::EncryptedContentInfo;
use der::asn1::{Any, BmpString, ObjectIdentifier, OctetString, SetOfVec};
use der::{Decode, Encode};
use hmac::{KeyInit, Mac};
use pkcs12::kdf::{Pkcs12KeyType, derive_key_utf8};
use pkcs12::pbe_params::{EncryptedPrivateKeyInfo, Pkcs12PbeParams};
use pkcs12::pfx::{Pfx, Version};
use pkcs12::safe_bag::SafeBag;
use pkcs12::{CertBag, DigestInfo, MacData};
use rsa::PrivateKey;
use rsa::pkcs8::{DecodePrivateKey, EncodePrivateKey};
use sha1::{Digest, Sha1};
use spki::AlgorithmIdentifierOwned;
use x509_cert::attr::{Attribute, AttributeValue, Attributes};

use crate::keys::Cert;
use crate::message::{Error, Result};

pub const ITERATIONS: i32 = 2048;
const SALT_LEN: usize = 8;

const OID_DATA: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.7.1");
const OID_ENCRYPTED_DATA: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.7.6");
pub const OID_PBE_SHA1_3DES: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.12.1.3");
const OID_SHA1: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.3.14.3.2.26");
const OID_FRIENDLY_NAME: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.9.20");
const OID_LOCAL_KEY_ID: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.9.21");
const OID_CERT_BAG: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.12.10.1.3");
const OID_SHROUDED_KEY_BAG: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.12.10.1.2");
const OID_X509_CERT: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.9.22.1");

type BoxError = Box<dyn std::error::Error + Send + Sync>;

fn salt() -> [u8; SALT_LEN] {
    rand::random()
}

/// pbeWithSHAAnd3-KeyTripleDES-CBC (RFC 7292 Appendix B/C).
fn encrypt(data: &[u8], password: &str) -> std::result::Result<(AlgorithmIdentifierOwned, Vec<u8>), BoxError> {
    let salt = salt();
    let key = derive_key_utf8::<Sha1>(password, &salt, Pkcs12KeyType::EncryptionKey, ITERATIONS, 24)?;
    let iv = derive_key_utf8::<Sha1>(password, &salt, Pkcs12KeyType::Iv, ITERATIONS, 8)?;
    let cipher = cbc::Encryptor::<des::TdesEde3>::new_from_slices(&key, &iv).map_err(|err| err.to_string())?;
    let encrypted = cipher.encrypt_padded_vec::<Pkcs7>(data);
    let params = Pkcs12PbeParams { salt: OctetString::new(salt.to_vec())?, iterations: ITERATIONS };
    let algorithm = AlgorithmIdentifierOwned { oid: OID_PBE_SHA1_3DES, parameters: Some(Any::encode_from(&params)?) };
    Ok((algorithm, encrypted))
}

fn bag_attributes(friendly_name: &str, local_key_id: &[u8]) -> std::result::Result<Attributes, BoxError> {
    let mut attributes = Attributes::new();
    attributes.insert(Attribute {
        oid: OID_FRIENDLY_NAME,
        values: SetOfVec::<AttributeValue>::from_iter([Any::encode_from(&BmpString::from_utf8(friendly_name)?)?])?,
    })?;
    attributes.insert(Attribute {
        oid: OID_LOCAL_KEY_ID,
        values: SetOfVec::<AttributeValue>::from_iter([Any::encode_from(&OctetString::new(local_key_id.to_vec())?)?])?,
    })?;
    Ok(attributes)
}

fn cert_bag(cert: &Cert, attributes: Option<Attributes>) -> std::result::Result<SafeBag, BoxError> {
    let bag = CertBag { cert_id: OID_X509_CERT, cert_value: OctetString::new(cert.der().to_vec())? };
    Ok(SafeBag { bag_id: OID_CERT_BAG, bag_value: bag.to_der()?, bag_attributes: attributes })
}

fn write(
    friendly_name: &str,
    key: &PrivateKey,
    cert: &Cert,
    ca: &Cert,
    password: &str,
) -> std::result::Result<Vec<u8>, BoxError> {
    let local_key_id = Sha1::digest(cert.der()).to_vec();
    let attributes = bag_attributes(friendly_name, &local_key_id)?;

    // Certificates: encrypted
    let cert_bags = vec![cert_bag(cert, Some(attributes.clone()))?, cert_bag(ca, None)?];
    let (algorithm, encrypted) = encrypt(&cert_bags.to_der()?, password)?;
    let certs = ContentInfo {
        content_type: OID_ENCRYPTED_DATA,
        content: Any::encode_from(&EncryptedData {
            version: CmsVersion::V0,
            enc_content_info: EncryptedContentInfo {
                content_type: OID_DATA,
                content_enc_alg: algorithm,
                encrypted_content: Some(OctetString::new(encrypted)?),
            },
            unprotected_attrs: None,
        })?,
    };

    // Key: a shrouded key bag in plain data
    let pkcs8 = key.to_pkcs8_der()?;
    let (algorithm, encrypted) = encrypt(pkcs8.as_bytes(), password)?;
    let shrouded =
        EncryptedPrivateKeyInfo { encryption_algorithm: algorithm, encrypted_data: OctetString::new(encrypted)? };
    let key_bags =
        vec![SafeBag { bag_id: OID_SHROUDED_KEY_BAG, bag_value: shrouded.to_der()?, bag_attributes: Some(attributes) }];
    let keys =
        ContentInfo { content_type: OID_DATA, content: Any::encode_from(&OctetString::new(key_bags.to_der()?)?)? };

    let auth_safe_der = vec![certs, keys].to_der()?;

    // MAC over the AuthenticatedSafe
    let mac_salt = salt();
    let mac_key = derive_key_utf8::<Sha1>(password, &mac_salt, Pkcs12KeyType::Mac, ITERATIONS, 20)?;
    let mut mac = hmac::Hmac::<Sha1>::new_from_slice(&mac_key).map_err(|err| err.to_string())?;
    mac.update(&auth_safe_der);
    let digest = mac.finalize().into_bytes().to_vec();

    let pfx = Pfx {
        version: Version::V3,
        auth_safe: ContentInfo {
            content_type: OID_DATA,
            content: Any::encode_from(&OctetString::new(auth_safe_der)?)?,
        },
        mac_data: Some(MacData {
            mac: DigestInfo {
                algorithm: AlgorithmIdentifierOwned { oid: OID_SHA1, parameters: Some(Any::null()) },
                digest: OctetString::new(digest)?,
            },
            mac_salt: OctetString::new(mac_salt.to_vec())?,
            iterations: ITERATIONS,
        }),
    };
    Ok(pfx.to_der()?)
}

/// A PKCS#12 keystore with the key, the certificate and its CA.
pub fn keystore(friendly_name: &str, key: &PrivateKey, cert: &Cert, ca: &Cert, password: &str) -> Result<Vec<u8>> {
    write(friendly_name, key, cert, ca, password)
        .map_err(|err| Error::new("crypto").with("what", "keystore").with("detail", err))
}

/// The key and the certificate of a keystore, or an error naming `file` (wrong password and so on).
pub fn load_keystore(data: &[u8], password: &str, file: &str) -> Result<(PrivateKey, Cert)> {
    use p12_keystore::error::Error as P12Error;

    let archive = p12_keystore::Pkcs12Archive::from_pkcs12(data, password).map_err(|err| match err {
        P12Error::MacError(_) | P12Error::UnpadError | P12Error::Pkcs5Error(_) => {
            Error::new("keystore.wrong_password").with("file", file)
        }
        other => Error::new("keystore.read").with("file", file).with("detail", other),
    })?;

    let empty = || Error::new("keystore.empty").with("file", file);
    let key_bag = archive.keys.first().ok_or_else(empty)?;
    let key = PrivateKey::from_pkcs8_der(key_bag.key.as_der())
        .map_err(|err| Error::new("keystore.read").with("file", file).with("detail", err))?;
    let public = key.to_public_key();

    // The certificate of the key: same public key (whatever the localKeyId says)
    let cert = archive
        .certs
        .iter()
        .filter_map(|bag| Cert::from_der(bag.cert.as_der()))
        .find(|cert| cert.public_key().as_ref() == Some(&public))
        .ok_or_else(empty)?;

    Ok((key, cert))
}

/// Whether the data looks like PBE-SHA1-3DES and nothing newer (for tests and the self-test).
pub fn uses_legacy_encryption(data: &[u8]) -> bool {
    let pbes2 = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x05, 0x0d];
    let triple_des = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x0c, 0x01, 0x03];
    let contains = |needle: &[u8]| data.windows(needle.len()).any(|w| w == needle);
    contains(&triple_des) && !contains(&pbes2)
}

/// Decode a PFX just enough to check its outer structure (tests).
pub fn mac_iterations(data: &[u8]) -> Option<i32> {
    Pfx::from_der(data).ok()?.mac_data.map(|mac| mac.iterations)
}
