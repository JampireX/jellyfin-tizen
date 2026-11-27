//! The Samsung CA certificates, bundled from `tools/certificate/samsung-ca/` and checked by fingerprint.

use sha2::{Digest, Sha256};

use crate::keys::Cert;
use crate::message::{Error, Result};

pub const AUTHOR_CA: &str = "vd_tizen_dev_author_ca.cer";
pub const DISTRIBUTOR_CA: &str = "vd_tizen_dev_public2.crt";

const AUTHOR_CA_PEM: &[u8] = include_bytes!("../../../certificate/samsung-ca/vd_tizen_dev_author_ca.cer");
const DISTRIBUTOR_CA_PEM: &[u8] = include_bytes!("../../../certificate/samsung-ca/vd_tizen_dev_public2.crt");

/// SHA-256 of the DER (see samsung-ca/README.md)
const AUTHOR_CA_SHA256: &str = "5079196a1c32872a8bce74523fc12ad3557e2d87c56fafba7c6d09dced13b710";
const DISTRIBUTOR_CA_SHA256: &str = "bf18859eb024cc1d63f008dcddd643077b0de53e958f35993ff0088d1a1d31ae";

#[derive(Debug, Clone)]
pub struct Cas {
    pub author: Cert,
    pub distributor: Cert,
}

pub fn fingerprint(cert: &Cert) -> String {
    Sha256::digest(cert.der()).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn parse(file: &str, pem: &[u8]) -> Result<Cert> {
    Cert::from_pem(&String::from_utf8_lossy(pem))
        .ok_or_else(|| Error::new("ca.read").with("file", file).with("detail", "not a PEM certificate"))
}

/// A CA certificate, checked against its pinned fingerprint.
pub fn load_pinned(file: &str, pem: &[u8], sha256: &str) -> Result<Cert> {
    let cert = parse(file, pem)?;
    if fingerprint(&cert) != sha256 {
        return Err(Error::new("ca.modified").with("file", file));
    }
    Ok(cert)
}

impl Cas {
    /// The bundled Samsung CAs.
    pub fn bundled() -> Result<Self> {
        Ok(Self {
            author: load_pinned(AUTHOR_CA, AUTHOR_CA_PEM, AUTHOR_CA_SHA256)?,
            distributor: load_pinned(DISTRIBUTOR_CA, DISTRIBUTOR_CA_PEM, DISTRIBUTOR_CA_SHA256)?,
        })
    }

    /// Other CAs, without a fingerprint check (tests against a fake Samsung service).
    pub fn from_pem(author: &str, distributor: &str) -> Result<Self> {
        Ok(Self {
            author: parse(AUTHOR_CA, author.as_bytes())?,
            distributor: parse(DISTRIBUTOR_CA, distributor.as_bytes())?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_samsung_cas() {
        let cas = Cas::bundled().unwrap();
        assert!(cas.author.subject().contains("Samsung VD Author CA"), "{}", cas.author.subject());
        assert!(cas.distributor.subject().contains("VD DEVELOPER Public CA Class"));
        assert_eq!(fingerprint(&cas.author), AUTHOR_CA_SHA256);
    }

    #[test]
    fn modified_ca_is_rejected() {
        let err = load_pinned(AUTHOR_CA, DISTRIBUTOR_CA_PEM, AUTHOR_CA_SHA256).unwrap_err();
        assert_eq!(err.to_string(), format!("Samsung CA certificate {AUTHOR_CA} is modified (fingerprint mismatch)"));
        assert_eq!(load_pinned(AUTHOR_CA, b"garbage", AUTHOR_CA_SHA256).unwrap_err().code(), "ca.read");
    }
}
