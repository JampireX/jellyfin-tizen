//! Test certificate authorities: the fake Samsung service of the tests and the self-test of the app
//! issue certificates with them (like `test/certificate/fakes.py`).

use std::time::{Duration, SystemTime};

use der::asn1::{Ia5String, OctetString};
use der::{Decode, Encode};
use rsa::pkcs1v15;
use rsa::{PrivateKey, PublicKey};
use sha2::Sha256;
use spki::{ObjectIdentifier, SubjectPublicKeyInfoOwned};
use x509_cert::builder::profile::BuilderProfile;
use x509_cert::builder::{Builder, CertificateBuilder};
use x509_cert::certificate::TbsCertificate;
use x509_cert::ext::Extension;
use x509_cert::ext::pkix::name::GeneralName;
use x509_cert::ext::pkix::{BasicConstraints, SubjectAltName};
use x509_cert::name::Name;
use x509_cert::request::CertReq;
use x509_cert::serial_number::SerialNumber;
use x509_cert::time::{Time, Validity};

use crate::keys::{self, Cert};
use crate::message::{Error, Result};

const OID_EXTENSION_REQUEST: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.113549.1.9.14");
const OID_BASIC_CONSTRAINTS: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.19");
const OID_SAN: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.17");
const DAY: Duration = Duration::from_secs(86_400);

struct Profile {
    subject: Name,
    issuer: Name,
    extensions: Vec<Extension>,
}

impl BuilderProfile for Profile {
    fn get_issuer(&self, _subject: &Name) -> Name {
        self.issuer.clone()
    }

    fn get_subject(&self) -> Name {
        self.subject.clone()
    }

    fn build_extensions(
        &self,
        _spk: spki::SubjectPublicKeyInfoRef<'_>,
        _issuer_spk: spki::SubjectPublicKeyInfoRef<'_>,
        _tbs: &TbsCertificate,
    ) -> x509_cert::builder::Result<Vec<Extension>> {
        Ok(self.extensions.clone())
    }
}

fn failed(detail: impl std::fmt::Display) -> Error {
    Error::new("crypto").with("what", "test certificate").with("detail", detail)
}

fn time(offset_days: i64) -> Result<Time> {
    let now = SystemTime::now();
    let shift = DAY * offset_days.unsigned_abs() as u32;
    let at = if offset_days < 0 { now - shift } else { now + shift };
    Time::try_from(at).map_err(failed)
}

/// Sign a certificate for `public_key` with `issuer_key` (SHA-256 with RSA, like the Python fakes).
pub fn sign(
    issuer_key: &PrivateKey,
    issuer: Name,
    subject: Name,
    public_key: SubjectPublicKeyInfoOwned,
    days: i64,
    extensions: Vec<Extension>,
) -> Result<Cert> {
    let profile = Profile { subject, issuer, extensions };
    let validity = Validity::new(time(-1)?, time(days)?);
    let serial = SerialNumber::generate(&mut rand::rng());
    let builder = CertificateBuilder::new(profile, serial, validity, public_key).map_err(failed)?;
    let signer = pkcs1v15::SigningKey::<Sha256>::new(issuer_key.clone());
    let cert = builder.build::<_, pkcs1v15::Signature>(&signer).map_err(failed)?;
    Cert::from_der(&cert.to_der().map_err(failed)?).ok_or_else(|| failed("unreadable certificate"))
}

fn ca_extension() -> Result<Extension> {
    let constraints = BasicConstraints { ca: true, path_len_constraint: None };
    Ok(Extension {
        extn_id: OID_BASIC_CONSTRAINTS,
        critical: true,
        extn_value: OctetString::new(constraints.to_der().map_err(failed)?).map_err(failed)?,
    })
}

/// A self-signed certificate.
pub fn self_signed(key: &PrivateKey, cn: &str, ca: bool) -> Result<Cert> {
    let name = keys::common_name(cn)?;
    let spki = SubjectPublicKeyInfoOwned::from_key(&key.to_public_key()).map_err(failed)?;
    let extensions = if ca { vec![ca_extension()?] } else { Vec::new() };
    sign(key, name.clone(), name, spki, 3650, extensions)
}

/// A test CA.
pub struct TestCa {
    pub key: PrivateKey,
    pub cert: Cert,
}

impl TestCa {
    pub fn new(cn: &str) -> Result<Self> {
        let key = keys::new_key()?;
        let cert = self_signed(&key, cn, true)?;
        Ok(Self { key, cert })
    }

    /// Issue a certificate for a CSR (PEM): its subject and extensions, valid for `days` (may be
    /// negative), for the CSR's key or `key`.
    pub fn issue(&self, csr_pem: &str, days: i64, key: Option<&PublicKey>) -> Result<String> {
        let der = keys::pem_decode(csr_pem, &["CERTIFICATE REQUEST"]).ok_or_else(|| failed("not a CSR"))?;
        let csr = CertReq::from_der(&der).map_err(failed)?;

        let mut extensions = Vec::new();
        for attribute in csr.info.attributes.iter().filter(|a| a.oid == OID_EXTENSION_REQUEST) {
            for value in attribute.values.iter() {
                extensions.extend(value.decode_as::<Vec<Extension>>().map_err(failed)?);
            }
        }

        let public_key = match key {
            Some(key) => SubjectPublicKeyInfoOwned::from_key(key).map_err(failed)?,
            None => csr.info.public_key.clone(),
        };
        let issuer = self.cert.x509().tbs_certificate().subject().clone();
        let cert = sign(&self.key, issuer, csr.info.subject.clone(), public_key, days, extensions)?;
        Ok(cert.pem())
    }

    /// Issue a distributor certificate for a CSR's subject and key, with other DUIDs in the SAN.
    pub fn issue_with_duids(&self, csr_pem: &str, duids: &[String]) -> Result<String> {
        let der = keys::pem_decode(csr_pem, &["CERTIFICATE REQUEST"]).ok_or_else(|| failed("not a CSR"))?;
        let csr = CertReq::from_der(&der).map_err(failed)?;
        let mut names =
            vec![GeneralName::UniformResourceIdentifier(Ia5String::new(keys::PACKAGE_URI).map_err(failed)?)];
        for duid in duids {
            let uri = format!("{}{duid}", keys::DEVICE_URI_PREFIX);
            names.push(GeneralName::UniformResourceIdentifier(Ia5String::new(&uri).map_err(failed)?));
        }
        let san = Extension {
            extn_id: OID_SAN,
            critical: false,
            extn_value: OctetString::new(SubjectAltName(names).to_der().map_err(failed)?).map_err(failed)?,
        };
        let issuer = self.cert.x509().tbs_certificate().subject().clone();
        let cert = sign(&self.key, issuer, csr.info.subject.clone(), csr.info.public_key.clone(), 365, vec![san])?;
        Ok(cert.pem())
    }

    pub fn pem(&self) -> String {
        self.cert.pem()
    }
}
