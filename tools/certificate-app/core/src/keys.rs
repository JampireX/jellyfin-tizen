//! Keys, certificate requests and issued certificates (port of `keys.py`; keystores are in `keystore.rs`).

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64ct::{Base64, Encoding};
use der::asn1::{Any, BitString, Ia5String, OctetString};
use der::{Decode, Encode, Reader, SliceReader, Tag, Tagged};
use rsa::pkcs1v15;
use rsa::signature::{SignatureEncoding, Signer, Verifier};
use rsa::{PrivateKey, PublicKey};
use serde::Serialize;
use sha1::Sha1;
use sha2::{Sha224, Sha256, Sha384, Sha512};
use spki::{
    AlgorithmIdentifierOwned, DecodePublicKey, DynSignatureAlgorithmIdentifier, EncodePublicKey, ObjectIdentifier,
    SubjectPublicKeyInfoOwned,
};
use x509_cert::Certificate;
use x509_cert::attr::{AttributeTypeAndValue, Attributes};
use x509_cert::ext::Extension;
use x509_cert::ext::pkix::SubjectAltName;
use x509_cert::ext::pkix::name::GeneralName;
use x509_cert::name::{Name, RdnSequence, RelativeDistinguishedName};
use x509_cert::request::{CertReq, CertReqInfo, ExtensionReq, Version};

use crate::message::{Error, Result, excerpt};

pub const KEY_BITS: usize = 2048;
pub const PACKAGE_URI: &str = "URN:tizen:packageid=";
pub const DEVICE_URI_PREFIX: &str = "URN:tizen:deviceid=";
pub const DISTRIBUTOR_CN: &str = "TizenSDK";
pub const DEFAULT_AUTHOR_NAME: &str = "Jellyfin";
/// The limit of a certificate's common name, in UTF-8 bytes like the Python tool (at most 32 Cyrillic letters)
pub const MAX_NAME_BYTES: usize = 64;

const OID_CN: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.4.3");
const OID_SAN: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.17");
const OID_RSA_SHA1: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.1.5");
const OID_RSA_SHA224: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.1.14");
const OID_RSA_SHA256: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.1.11");
const OID_RSA_SHA384: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.1.12");
const OID_RSA_SHA512: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.1.13");
const OID_RSA_PSS: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.1.10");
const OID_MGF1: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.1.8");
const OID_SHA1: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.3.14.3.2.26");
const OID_SHA256: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.1");
const OID_SHA384: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.2");
const OID_SHA512: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.3");

fn crypto_error(what: &str, detail: impl std::fmt::Display) -> Error {
    Error::new("crypto").with("what", what).with("detail", detail)
}

/// A new RSA 2048 key (e = 65537).
pub fn new_key() -> Result<PrivateKey> {
    PrivateKey::new(&mut rand::rng(), KEY_BITS).map_err(|err| crypto_error("key", err))
}

/// The author name for the certificate: trimmed, 1 to 64 bytes in UTF-8, no control characters.
pub fn author_name(name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() || name.len() > MAX_NAME_BYTES || name.chars().any(char::is_control) {
        return Err(Error::new("name.invalid"));
    }
    Ok(name.to_string())
}

/// `CN=<cn>` as a UTF8String, like `cryptography`'s `NameAttribute(COMMON_NAME, cn)`.
pub fn common_name(cn: &str) -> Result<Name> {
    let build = || -> der::Result<Name> {
        let mut rdn = RelativeDistinguishedName::default();
        rdn.insert(AttributeTypeAndValue { oid: OID_CN, value: Any::new(Tag::Utf8String, cn.as_bytes())? })?;
        let mut sequence = RdnSequence::default();
        sequence.push(rdn);
        Name::from_der(&sequence.to_der()?)
    };
    build().map_err(|err| crypto_error("name", err))
}

pub fn pem_encode(label: &str, der: &[u8]) -> String {
    let encoded = Base64::encode_string(der);
    let mut out = format!("-----BEGIN {label}-----\n");
    for chunk in encoded.as_bytes().chunks(64) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        out.push('\n');
    }
    out.push_str(&format!("-----END {label}-----\n"));
    out
}

/// The DER of the first PEM block with one of the labels, anywhere in the text.
pub fn pem_decode(text: &str, labels: &[&str]) -> Option<Vec<u8>> {
    let (label, start) = labels
        .iter()
        .filter_map(|label| text.find(&format!("-----BEGIN {label}-----")).map(|index| (*label, index)))
        .min_by_key(|(_, index)| *index)?;
    let body_start = start + format!("-----BEGIN {label}-----").len();
    let body_len = text[body_start..].find(&format!("-----END {label}-----"))?;
    let body: String = text[body_start..body_start + body_len].chars().filter(|c| !c.is_whitespace()).collect();
    Base64::decode_vec(&body).ok()
}

fn request(key: &PrivateKey, subject: Name, extensions: Vec<Extension>) -> Result<String> {
    let build = || -> std::result::Result<String, Box<dyn std::error::Error>> {
        let signer = pkcs1v15::SigningKey::<Sha512>::new(key.clone());
        let mut attributes = Attributes::new();
        if !extensions.is_empty() {
            attributes.insert(ExtensionReq(extensions).try_into()?)?;
        }
        let info = CertReqInfo {
            version: Version::V1,
            subject,
            public_key: SubjectPublicKeyInfoOwned::from_key(&key.to_public_key())?,
            attributes,
        };
        let signature = signer.try_sign(&info.to_der()?)?;
        let csr = CertReq {
            info,
            algorithm: signer.signature_algorithm_identifier()?,
            signature: BitString::from_bytes(&signature.to_vec())?,
        };
        Ok(pem_encode("CERTIFICATE REQUEST", &csr.to_der()?))
    };
    build().map_err(|err| crypto_error("certificate request", err))
}

/// CSR for an author certificate: CN=<name>, SHA-512.
pub fn author_request(key: &PrivateKey, name: &str) -> Result<String> {
    request(key, common_name(name)?, Vec::new())
}

/// CSR for a distributor certificate: CN=TizenSDK, the DUIDs as URN subject alternative names.
pub fn distributor_request(key: &PrivateKey, duids: &[String]) -> Result<String> {
    let build = || -> der::Result<Extension> {
        let mut names = vec![GeneralName::UniformResourceIdentifier(Ia5String::new(PACKAGE_URI)?)];
        for duid in duids {
            names.push(GeneralName::UniformResourceIdentifier(Ia5String::new(&format!("{DEVICE_URI_PREFIX}{duid}"))?));
        }
        Ok(Extension {
            extn_id: OID_SAN,
            critical: false,
            extn_value: OctetString::new(SubjectAltName(names).to_der()?)?,
        })
    };
    let extension = build().map_err(|err| crypto_error("certificate request", err))?;
    request(key, common_name(DISTRIBUTOR_CN)?, vec![extension])
}

/// Validity and contents of a certificate, for the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CertInfo {
    pub subject: String,
    pub issuer: String,
    /// `YYYY-MM-DD` (UTC)
    pub not_before: String,
    pub not_after: String,
    pub expired: bool,
    /// DUIDs in a distributor certificate
    pub duids: Vec<String>,
}

/// A parsed X.509 certificate with its DER encoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cert {
    der: Vec<u8>,
    cert: Certificate,
}

pub fn format_date(time: SystemTime) -> String {
    let seconds = time.duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    match der::DateTime::from_unix_duration(Duration::from_secs(seconds)) {
        Ok(date) => format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day()),
        Err(_) => "?".to_string(),
    }
}

impl Cert {
    pub fn from_der(der: &[u8]) -> Option<Self> {
        let cert = Certificate::from_der(der).ok()?;
        Some(Self { der: der.to_vec(), cert })
    }

    /// The first `CERTIFICATE` block of a PEM text.
    pub fn from_pem(text: &str) -> Option<Self> {
        Self::from_der(&pem_decode(text, &["CERTIFICATE", "X509 CERTIFICATE"])?)
    }

    /// A PEM file, or None if it can't be read (like `keys.load_cert`).
    pub fn load(path: &std::path::Path) -> Option<Self> {
        Self::from_pem(&String::from_utf8_lossy(&std::fs::read(path).ok()?))
    }

    pub fn der(&self) -> &[u8] {
        &self.der
    }

    pub fn x509(&self) -> &Certificate {
        &self.cert
    }

    pub fn pem(&self) -> String {
        pem_encode("CERTIFICATE", &self.der)
    }

    pub fn subject(&self) -> String {
        self.cert.tbs_certificate().subject().to_string()
    }

    pub fn issuer(&self) -> String {
        self.cert.tbs_certificate().issuer().to_string()
    }

    pub fn not_before(&self) -> SystemTime {
        self.cert.tbs_certificate().validity().not_before.to_system_time()
    }

    pub fn not_after(&self) -> SystemTime {
        self.cert.tbs_certificate().validity().not_after.to_system_time()
    }

    pub fn expired(&self) -> bool {
        self.not_after() <= SystemTime::now()
    }

    pub fn public_key(&self) -> Option<PublicKey> {
        let spki = self.cert.tbs_certificate().subject_public_key_info().to_der().ok()?;
        PublicKey::from_public_key_der(&spki).ok()
    }

    /// DUIDs in the subject alternative names of a distributor certificate.
    pub fn device_ids(&self) -> Vec<String> {
        let Some(extensions) = self.cert.tbs_certificate().extensions() else {
            return Vec::new();
        };
        let Some(san) = extensions.iter().find(|ext| ext.extn_id == OID_SAN) else {
            return Vec::new();
        };
        let Ok(SubjectAltName(names)) = SubjectAltName::from_der(san.extn_value.as_bytes()) else {
            return Vec::new();
        };
        names
            .iter()
            .filter_map(|name| match name {
                GeneralName::UniformResourceIdentifier(uri) => {
                    uri.as_str().strip_prefix(DEVICE_URI_PREFIX).map(str::to_string)
                }
                _ => None,
            })
            .collect()
    }

    pub fn info(&self) -> CertInfo {
        CertInfo {
            subject: self.subject(),
            issuer: self.issuer(),
            not_before: format_date(self.not_before()),
            not_after: format_date(self.not_after()),
            expired: self.expired(),
            duids: self.device_ids(),
        }
    }

    /// The bytes the signature covers, as they are in the certificate (not re-encoded).
    fn tbs_bytes(&self) -> Option<&[u8]> {
        let mut reader = SliceReader::new(&self.der).ok()?;
        reader
            .sequence(|inner| {
                let tbs = inner.tlv_bytes()?;
                inner.tlv_bytes()?;
                inner.tlv_bytes()?;
                Ok::<_, der::Error>(tbs)
            })
            .ok()
    }

    /// Whether `ca` issued this certificate: issuer name and signature (`verify_directly_issued_by`).
    pub fn is_issued_by(&self, ca: &Cert) -> bool {
        if !names_equal(self.cert.tbs_certificate().issuer(), ca.cert.tbs_certificate().subject()) {
            return false;
        }
        let (Some(tbs), Some(key)) = (self.tbs_bytes(), ca.public_key()) else {
            return false;
        };
        let Some(signature) = self.cert.signature().as_bytes() else {
            return false;
        };
        verify_signature(self.cert.signature_algorithm(), &key, tbs, signature)
    }
}

macro_rules! verify_with {
    ($scheme:ident, $digest:ty, $key:expr, $data:expr, $signature:expr) => {
        rsa::$scheme::Signature::try_from($signature)
            .map(|signature| rsa::$scheme::VerifyingKey::<$digest>::new($key.clone()).verify($data, &signature).is_ok())
            .unwrap_or(false)
    };
    ($scheme:ident, $digest:ty, $key:expr, $data:expr, $signature:expr, $salt:expr) => {
        rsa::$scheme::Signature::try_from($signature)
            .map(|signature| {
                rsa::$scheme::VerifyingKey::<$digest>::new_with_salt_len($key.clone(), $salt)
                    .verify($data, &signature)
                    .is_ok()
            })
            .unwrap_or(false)
    };
}

/// RSA PKCS#1 v1.5 with SHA-1/224/256/384/512 or RSA-PSS.
fn verify_signature(algorithm: &AlgorithmIdentifierOwned, key: &PublicKey, data: &[u8], signature: &[u8]) -> bool {
    match algorithm.oid {
        OID_RSA_SHA1 => verify_with!(pkcs1v15, Sha1, key, data, signature),
        OID_RSA_SHA224 => verify_with!(pkcs1v15, Sha224, key, data, signature),
        OID_RSA_SHA256 => verify_with!(pkcs1v15, Sha256, key, data, signature),
        OID_RSA_SHA384 => verify_with!(pkcs1v15, Sha384, key, data, signature),
        OID_RSA_SHA512 => verify_with!(pkcs1v15, Sha512, key, data, signature),
        OID_RSA_PSS => verify_pss(algorithm, key, data, signature),
        _ => false,
    }
}

/// RSASSA-PSS-params ::= SEQUENCE { [0] hashAlgorithm DEFAULT sha1, [1] maskGenAlgorithm DEFAULT mgf1SHA1,
/// [2] saltLength DEFAULT 20, [3] trailerField DEFAULT 1 }
fn verify_pss(algorithm: &AlgorithmIdentifierOwned, key: &PublicKey, data: &[u8], signature: &[u8]) -> bool {
    fn hash_oid(any: &Any) -> Option<ObjectIdentifier> {
        AlgorithmIdentifierOwned::from_der(any.value()).ok().map(|alg| alg.oid)
    }

    let mut hash = OID_SHA1;
    let mut mgf_hash = OID_SHA1;
    let mut salt_len: usize = 20;

    if let Some(params) = &algorithm.parameters {
        let Ok(fields) = params.decode_as::<Vec<Any>>() else {
            return false;
        };
        for field in &fields {
            let tag = field.tag();
            let Tag::ContextSpecific { number, .. } = tag else {
                return false;
            };
            match number.value() {
                0 => match hash_oid(field) {
                    Some(oid) => hash = oid,
                    None => return false,
                },
                1 => {
                    let Ok(mgf) = AlgorithmIdentifierOwned::from_der(field.value()) else {
                        return false;
                    };
                    if mgf.oid != OID_MGF1 {
                        return false;
                    }
                    match mgf
                        .parameters
                        .as_ref()
                        .and_then(|p| p.to_der().ok())
                        .and_then(|p| AlgorithmIdentifierOwned::from_der(&p).ok())
                    {
                        Some(alg) => mgf_hash = alg.oid,
                        None => return false,
                    }
                }
                2 => match der::asn1::Uint::from_der(field.value()).ok().and_then(|n| {
                    let bytes = n.as_bytes();
                    (bytes.len() <= 2).then(|| bytes.iter().fold(0usize, |acc, b| acc << 8 | usize::from(*b)))
                }) {
                    Some(len) => salt_len = len,
                    None => return false,
                },
                _ => {}
            }
        }
    }

    if hash != mgf_hash {
        return false;
    }
    match hash {
        OID_SHA1 => verify_with!(pss, Sha1, key, data, signature, salt_len),
        OID_SHA256 => verify_with!(pss, Sha256, key, data, signature, salt_len),
        OID_SHA384 => verify_with!(pss, Sha384, key, data, signature, salt_len),
        OID_SHA512 => verify_with!(pss, Sha512, key, data, signature, salt_len),
        _ => false,
    }
}

fn string_value(any: &Any) -> String {
    let bytes = any.value();
    match any.tag() {
        Tag::BmpString => {
            let units: Vec<u16> =
                bytes.chunks(2).map(|c| u16::from_be_bytes([c[0], *c.get(1).unwrap_or(&0)])).collect();
            String::from_utf16_lossy(&units)
        }
        Tag::TeletexString => bytes.iter().map(|&b| char::from(b)).collect(),
        Tag::Utf8String | Tag::PrintableString | Tag::Ia5String | Tag::VisibleString | Tag::NumericString => {
            String::from_utf8_lossy(bytes).into_owned()
        }
        tag => format!("#{tag}:{}", Base64::encode_string(bytes)),
    }
}

/// Names compared like `cryptography` does: attribute types and string values, regardless of the
/// string type and of the attribute order inside an RDN.
pub fn names_equal(a: &Name, b: &Name) -> bool {
    fn normalized(name: &Name) -> Vec<Vec<(String, String)>> {
        name.iter_rdn()
            .map(|rdn| {
                let mut atvs: Vec<(String, String)> =
                    rdn.iter().map(|atv| (atv.oid.to_string(), string_value(&atv.value))).collect();
                atvs.sort();
                atvs
            })
            .collect()
    }
    normalized(a) == normalized(b)
}

/// Parse a certificate issued by Samsung and check it belongs to `key` and is signed by `ca`.
pub fn check_issued(pem: &str, key: &PrivateKey, ca: &Cert, what: &str) -> Result<Cert> {
    let Some(cert) = Cert::from_pem(pem.trim()) else {
        return Err(Error::new("issued.not_cert").with("what", what).with("answer", excerpt(pem, 300)));
    };

    if cert.public_key().as_ref() != Some(key.as_public_key()) {
        return Err(Error::new("issued.other_key").with("what", what));
    }

    if !cert.is_issued_by(ca) {
        return Err(Error::new("issued.unexpected_ca").with("what", what).with("issuer", cert.issuer()));
    }

    Ok(cert)
}

/// Verify the signature of our own certificate request (self-test).
pub fn verify_request(pem: &str) -> bool {
    let Some(der) = pem_decode(pem, &["CERTIFICATE REQUEST"]) else {
        return false;
    };
    let Ok(csr) = CertReq::from_der(&der) else {
        return false;
    };
    let (Ok(info), Ok(spki)) = (csr.info.to_der(), csr.info.public_key.to_der()) else {
        return false;
    };
    let Ok(key) = PublicKey::from_public_key_der(&spki) else {
        return false;
    };
    let Some(signature) = csr.signature.as_bytes() else {
        return false;
    };
    verify_signature(&csr.algorithm, &key, &info, signature)
}

/// The SPKI DER of a key (to compare keys).
pub fn public_key_der(key: &PublicKey) -> Option<Vec<u8>> {
    key.to_public_key_der().ok().map(|doc| doc.as_bytes().to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn author_name_rules() {
        assert_eq!(author_name("  Jellyfin ").unwrap(), "Jellyfin");
        for good in ["My Name", &"x".repeat(64), &"Я".repeat(32)] {
            assert_eq!(author_name(good).unwrap(), good);
        }
        for bad in ["", "   ", "a\nb", "a\tb", "a\u{7f}b", &"x".repeat(65), &"Я".repeat(33)] {
            assert_eq!(author_name(bad).unwrap_err().code(), "name.invalid", "{bad:?}");
        }
    }

    #[test]
    fn pem_round_trip_and_search() {
        let pem = pem_encode("CERTIFICATE", &[1, 2, 3, 4]);
        assert_eq!(pem, "-----BEGIN CERTIFICATE-----\nAQIDBA==\n-----END CERTIFICATE-----\n");
        let noisy = format!("Some text\r\n{}\r\nmore", pem.replace('\n', "\r\n"));
        assert_eq!(pem_decode(&noisy, &["CERTIFICATE"]).unwrap(), [1, 2, 3, 4]);
        assert!(pem_decode("nothing", &["CERTIFICATE"]).is_none());
        assert!(Cert::from_pem("Error 42").is_none());
    }

    #[test]
    fn names_compare_by_value() {
        let utf8 = common_name("Samsung").unwrap();
        let mut rdn = RelativeDistinguishedName::default();
        rdn.insert(AttributeTypeAndValue {
            oid: OID_CN,
            value: Any::new(Tag::PrintableString, "Samsung".as_bytes()).unwrap(),
        })
        .unwrap();
        let mut sequence = RdnSequence::default();
        sequence.push(rdn);
        let printable = Name::from_der(&sequence.to_der().unwrap()).unwrap();
        assert!(names_equal(&utf8, &printable));
        assert!(!names_equal(&utf8, &common_name("Other").unwrap()));
    }

    #[test]
    fn format_date_utc() {
        assert_eq!(format_date(UNIX_EPOCH + Duration::from_secs(1_781_827_598)), "2026-06-19");
    }
}
