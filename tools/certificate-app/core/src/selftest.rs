//! A self-test without network and display, for CI: `jellyfin-tizen-certificate.exe --self-test <file>`.

use crate::ca::Cas;
use crate::issuer::{self, Issuer};
use crate::keys;
use crate::keystore;
use crate::message::{Error, Result};
use crate::testing;

const PASSWORD: &str = "SelfTest1!";

fn check(ok: bool, what: &str) -> Result<()> {
    if ok { Ok(()) } else { Err(Error::internal(format!("self-test: {what}"))) }
}

/// Load and check the CAs, create a key, the requests and a keystore, and read the keystore back.
pub fn run() -> Result<()> {
    let cas = Cas::bundled()?;
    check(!cas.author.expired() && !cas.distributor.expired(), "the bundled CAs are valid")?;

    let key = keys::new_key()?;
    let author = keys::author_request(&key, keys::DEFAULT_AUTHOR_NAME)?;
    check(keys::verify_request(&author), "author request signature")?;
    let distributor = keys::distributor_request(&key, &["SELF-TEST".to_string()])?;
    check(keys::verify_request(&distributor), "distributor request signature")?;

    let ca = testing::TestCa::new("Self-test CA")?;
    let issued = ca.issue(&distributor, 30, None)?;
    let cert = keys::check_issued(&issued, &key, &ca.cert, "distributor")?;
    check(cert.device_ids() == ["SELF-TEST"], "DUIDs in the certificate")?;
    check(keys::check_issued(&issued, &key, &cas.distributor, "distributor").is_err(), "foreign CA rejected")?;

    let p12 = keystore::keystore("distributor", &key, &cert, &cas.distributor, PASSWORD)?;
    check(keystore::uses_legacy_encryption(&p12), "PBE-SHA1-3DES keystore")?;
    let (loaded_key, loaded_cert) = keystore::load_keystore(&p12, PASSWORD, "self-test.p12")?;
    check(loaded_key == key && loaded_cert == cert, "keystore round trip")?;
    check(
        keystore::load_keystore(&p12, "Wrong1234", "self-test.p12").map_err(|e| e.code()).err()
            == Some("keystore.wrong_password"),
        "wrong password detected",
    )?;

    // The TLS stack (rustls, platform verifier) initializes
    Issuer::new(issuer::BASE_URL, false, issuer::TIMEOUT)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn self_test_passes() {
        super::run().unwrap();
    }
}
