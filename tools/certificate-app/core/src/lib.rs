//! Samsung TV developer certificates (author + distributor) without Tizen Studio: a port of
//! `tools/certificate/samsung_certificate` (Python) for the Jellyfin Tizen Certificate app.
//!
//! The flow follows Samsung's own Apache-2.0 tooling (Samsung/tizen-agent-skills): Samsung Account login
//! in the browser, certificate requests signed by Samsung's service, PKCS#12 keystores readable by the
//! Tizen CLI.

pub mod ca;
pub mod cancel;
pub mod duid;
pub mod files;
pub mod issue;
pub mod issuer;
pub mod keys;
pub mod keystore;
pub mod login;
pub mod message;
pub mod password;
pub mod sdb;
pub mod selftest;
#[doc(hidden)]
pub mod testing;

pub use cancel::CancelToken;
pub use files::{FolderInfo, inspect};
pub use issue::{IssueRequest, Reporter, Service, Stage, Summary, issue};
pub use message::{Error, Message, Result};
