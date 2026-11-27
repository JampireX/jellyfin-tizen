//! Password rules for a new certificate (like `cli.check_password`, plus no trailing '=').

use crate::message::{Error, Result};

pub const MIN_LEN: usize = 8;

/// The rules a new password must follow, one flag each (for the UI and the check).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rules {
    pub length: bool,
    pub upper: bool,
    pub lower: bool,
    pub digit: bool,
    /// Only printable ASCII 0x21-0x7e: latin letters, digits and symbols, no spaces
    pub charset: bool,
    /// Doesn't end with '=' (old versions of the NAS updater cut one off)
    pub no_trailing_equals: bool,
}

pub fn rules(password: &str) -> Rules {
    Rules {
        length: password.chars().count() >= MIN_LEN,
        upper: password.chars().any(|c| c.is_ascii_uppercase()),
        lower: password.chars().any(|c| c.is_ascii_lowercase()),
        digit: password.chars().any(|c| c.is_ascii_digit()),
        charset: !password.is_empty() && password.chars().all(|c| ('\x21'..='\x7e').contains(&c)),
        no_trailing_equals: !password.ends_with('='),
    }
}

/// Check a new password.
pub fn check(password: &str) -> Result<()> {
    let rules = rules(password);
    if !(rules.length && rules.upper && rules.lower && rules.digit) {
        return Err(Error::new("password.rules"));
    }
    if !rules.charset {
        return Err(Error::new("password.charset"));
    }
    if !rules.no_trailing_equals {
        return Err(Error::new("password.trailing_equals"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_a_good_password() {
        check("Jellyf1n!").unwrap();
        check("NewPassw0rd").unwrap();
        check("Abcdefg1=x").unwrap();
    }

    #[test]
    fn rejects_like_the_python_tool() {
        for password in ["short1A", "alllowercase1", "ALLUPPER123", "NoDigitsHere", "Пароль123a"] {
            assert_eq!(check(password).unwrap_err().code(), "password.rules", "{password}");
        }
        for password in ["With space1A", "Passwörd1A", "Tab\tPassw0rd"] {
            assert_eq!(check(password).unwrap_err().code(), "password.charset", "{password}");
        }
        assert!(check("short1A").unwrap_err().to_string().contains("password"));
    }

    #[test]
    fn rejects_a_trailing_equals_sign() {
        assert_eq!(check("Passw0rd=").unwrap_err().code(), "password.trailing_equals");
        assert!(!rules("Passw0rd==").no_trailing_equals);
    }
}
