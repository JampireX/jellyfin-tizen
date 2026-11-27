//! Create or extend the certificate in a folder (port of `cli.run`).

use std::ops::RangeInclusive;
use std::path::Path;
use std::time::Duration;

use rsa::PrivateKey;
use serde::{Deserialize, Serialize};

use crate::ca::Cas;
use crate::cancel::CancelToken;
use crate::files::{self, OutFile};
use crate::issuer::{self, Issuer};
use crate::keys::{self, Cert, CertInfo};
use crate::keystore;
use crate::login::{self, LoginServer};
use crate::message::{Error, Message, Result};
use crate::{duid, password};

/// Samsung's endpoints and CAs (other ones in tests).
#[derive(Debug, Clone)]
pub struct Service {
    pub issuer_url: String,
    pub login_url: String,
    pub login_ports: RangeInclusive<u16>,
    pub login_timeout: Duration,
    pub http_timeout: Duration,
    pub cas: Cas,
}

impl Service {
    pub fn samsung() -> Result<Self> {
        Ok(Self {
            issuer_url: issuer::BASE_URL.to_string(),
            login_url: login::LOGIN_URL.to_string(),
            login_ports: login::PORTS,
            login_timeout: login::TIMEOUT,
            http_timeout: issuer::TIMEOUT,
            cas: Cas::bundled()?,
        })
    }
}

/// What the user entered. No `Debug`: it holds the password.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IssueRequest {
    pub folder: String,
    pub duids: Vec<String>,
    pub author_name: String,
    pub new_author: bool,
    pub password: String,
    /// Required when a new author certificate is created
    pub password_repeat: Option<String>,
    pub insecure: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Prepare,
    Login,
    Author,
    Distributor,
    Write,
}

/// Progress for the UI.
pub trait Reporter: Send + Sync {
    fn note(&self, note: Message);
    fn stage(&self, stage: Stage);
    /// The Samsung Account URL: the UI shows it (Open/Copy) and opens the browser.
    fn login_url(&self, url: &str);
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub folder: String,
    pub files: Vec<String>,
    pub new_author: bool,
    pub author_backup: bool,
    pub author: CertInfo,
    pub distributor: CertInfo,
    pub duids: Vec<String>,
    pub nas_files: Vec<String>,
}

/// DUIDs of the existing distributor certificate (distributor.crt and distributor.p12, merged) and the
/// files they were read from (like `cli.existing_duids`). It's an error only if one of the files is there
/// and none could be read: then the TVs would silently get lost.
fn existing_duids(folder: &Path, password: &str, reporter: &dyn Reporter) -> Result<(Vec<String>, Vec<&'static str>)> {
    let crt = folder.join(files::DISTRIBUTOR_CRT);
    let p12 = folder.join(files::DISTRIBUTOR_P12);
    let mut found: Vec<String> = Vec::new();
    let mut read: Vec<&'static str> = Vec::new();
    let mut crt_unreadable = false;
    let mut p12_unreadable = false;

    if crt.exists() {
        match Cert::load(&crt) {
            Some(cert) => {
                found.extend(cert.device_ids());
                read.push(files::DISTRIBUTOR_CRT);
            }
            None => crt_unreadable = true,
        }
    }

    if p12.exists() {
        let data = std::fs::read(&p12)
            .map_err(|err| Error::new("keystore.read").with("file", files::display(&p12)).with("detail", err))?;
        match keystore::load_keystore(&data, password, files::DISTRIBUTOR_P12) {
            Ok((_, cert)) => {
                found.extend(cert.device_ids());
                read.push(files::DISTRIBUTOR_P12);
            }
            Err(_) => p12_unreadable = true,
        }
    }

    let folder_name = files::display(folder);
    if p12_unreadable && read.is_empty() {
        return Err(Error::new("keystore.distributor_password").with("folder", folder_name));
    }
    if crt_unreadable && read.is_empty() {
        return Err(Error::new("distributor.unreadable").with("folder", folder_name));
    }
    if p12_unreadable {
        reporter.note(Message::new("note.p12_other_password"));
    }
    if crt_unreadable {
        reporter.note(Message::new("note.crt_unreadable"));
    }

    Ok((duid::merge([found.iter()])?, read))
}

/// Issue the certificates and write them to the folder. Nothing is written unless everything is
/// issued and checked.
pub fn issue(
    request: &IssueRequest,
    service: &Service,
    reporter: &dyn Reporter,
    cancel: &CancelToken,
) -> Result<Summary> {
    reporter.stage(Stage::Prepare);

    // What can be checked without the folder and the password first
    let folder_text = request.folder.trim();
    if folder_text.is_empty() {
        return Err(Error::new("folder.empty"));
    }
    let given = duid::merge([request.duids.iter()])?;
    let folder = files::absolute(Path::new(folder_text));
    let folder_name = files::display(&folder);
    if folder.exists() && !folder.is_dir() {
        return Err(Error::new("folder.not_dir").with("folder", &folder_name));
    }

    let author_p12 = folder.join(files::AUTHOR_P12);
    let has_author = author_p12.is_file();
    let keep_author = has_author && !request.new_author;
    let has_distributor = folder.join(files::DISTRIBUTOR_CRT).exists() || folder.join(files::DISTRIBUTOR_P12).exists();
    if given.is_empty() && !has_distributor {
        return Err(Error::new("duid.none"));
    }
    let author_name = if keep_author { None } else { Some(keys::author_name(&request.author_name)?) };

    // Password: the rules for a new one; an old one is checked by the existing keystore
    if keep_author {
        if request.password.is_empty() {
            return Err(Error::new("password.empty"));
        }
    } else {
        password::check(&request.password)?;
        if request.password_repeat.as_deref() != Some(request.password.as_str()) {
            return Err(Error::new("password.mismatch"));
        }
    }

    reporter.note(Message::new("note.folder").with("folder", &folder_name));
    if !has_author {
        reporter.note(Message::new("note.new_author").with("folder", &folder_name));
    } else if request.new_author {
        reporter.note(Message::new("note.replace_author").with("file", files::display(&author_p12)));
    }
    if has_author && !has_distributor {
        reporter.note(Message::new("note.tvs_unknown").with("folder", &folder_name));
    }

    let folder = files::prepare_folder(&folder)?;

    let kept: Option<(PrivateKey, Cert)> = if keep_author {
        let data = std::fs::read(&author_p12)
            .map_err(|err| Error::new("keystore.read").with("file", files::display(&author_p12)).with("detail", err))?;
        let (key, cert) = keystore::load_keystore(&data, &request.password, files::AUTHOR_P12)?;
        let until = keys::format_date(cert.not_after());
        if cert.expired() {
            return Err(Error::new("author.expired").with("date", until));
        }
        reporter.note(Message::new("note.keep_author").with("file", files::display(&author_p12)).with("date", until));
        Some((key, cert))
    } else {
        None
    };

    // DUIDs: those of the existing distributor certificate (the password opens distributor.p12), then the given ones
    let (existing, sources) = existing_duids(&folder, &request.password, reporter)?;
    if !sources.is_empty() {
        let duids = if existing.is_empty() { "-".to_string() } else { existing.join(", ") };
        reporter.note(Message::new("note.old_duids").with("source", sources.join(" + ")).with("duids", duids));
    }
    let duids = duid::merge([existing.iter(), given.iter()])?;
    if duids.is_empty() {
        return Err(Error::new("duid.none"));
    }
    reporter.note(Message::new("note.duids").with("duids", duids.join(", ")));
    cancel.check()?;

    reporter.note(Message::new("note.keys"));
    let author_request = match &author_name {
        Some(name) => {
            let key = keys::new_key()?;
            let csr = keys::author_request(&key, name)?;
            Some((key, csr))
        }
        None => None,
    };
    cancel.check()?;
    let distributor_key = keys::new_key()?;
    let distributor_csr = keys::distributor_request(&distributor_key, &duids)?;
    cancel.check()?;

    let issuer = Issuer::new(&service.issuer_url, request.insecure, service.http_timeout)?;

    reporter.stage(Stage::Login);
    let server = LoginServer::bind(service.login_ports.clone())?;
    reporter.note(Message::new("note.login").with("minutes", service.login_timeout.as_secs() / 60));
    reporter.login_url(&server.url(&service.login_url));
    let token = server.wait(service.login_timeout, cancel)?;
    let who = if token.email.is_empty() { token.user_id.clone() } else { token.email.clone() };
    reporter.note(Message::new("note.logged_in").with("who", who));

    let (author_key, author_cert, new_author) = match (kept, author_request) {
        (Some((key, cert)), _) => (key, cert, false),
        (None, Some((key, csr))) => {
            reporter.stage(Stage::Author);
            reporter.note(Message::new("note.request_author"));
            let pem = issuer.request_author(&token, &csr, cancel)?;
            let cert = keys::check_issued(&pem, &key, &service.cas.author, "author")?;
            (key, cert, true)
        }
        (None, None) => return Err(Error::internal("no author key")),
    };

    reporter.stage(Stage::Distributor);
    reporter.note(Message::new("note.request_distributor"));
    let (profile, pem) = issuer.request_distributor(&token, &distributor_csr, cancel)?;
    let distributor_cert = keys::check_issued(&pem, &distributor_key, &service.cas.distributor, "distributor")?;

    // Every requested TV is in the certificate (compared case-insensitively, like `keys.missing_devices`)
    let issued: Vec<String> = distributor_cert.device_ids().iter().map(|id| id.to_uppercase()).collect();
    let missing: Vec<&str> =
        duids.iter().filter(|id| !issued.contains(&id.to_uppercase())).map(String::as_str).collect();
    if !missing.is_empty() {
        return Err(Error::new("issued.missing_duids").with("duids", missing.join(", ")));
    }
    reporter.note(Message::new("note.checked"));

    // All files in memory first
    let mut out = Vec::new();
    if new_author {
        let p12 = keystore::keystore("author", &author_key, &author_cert, &service.cas.author, &request.password)?;
        out.push(OutFile { name: files::AUTHOR_P12, data: p12, secret: true });
        out.push(OutFile { name: files::AUTHOR_CRT, data: author_cert.pem().into_bytes(), secret: false });
    }
    let p12 = keystore::keystore(
        "distributor",
        &distributor_key,
        &distributor_cert,
        &service.cas.distributor,
        &request.password,
    )?;
    out.push(OutFile { name: files::DISTRIBUTOR_P12, data: p12, secret: true });
    out.push(OutFile { name: files::DISTRIBUTOR_CRT, data: distributor_cert.pem().into_bytes(), secret: false });
    out.push(OutFile { name: files::DEVICE_PROFILE, data: profile.into_bytes(), secret: false });
    out.push(OutFile {
        name: files::PASSWORDS,
        data: format!("CERT_PASSWORD={}\n", request.password).into_bytes(),
        secret: true,
    });

    // The new keystores open with the password and hold the issued certificates
    for (file, cert) in out.iter().filter(|f| f.name.ends_with(".p12")).zip(if new_author {
        vec![&author_cert, &distributor_cert]
    } else {
        vec![&distributor_cert]
    }) {
        let (_, stored) = keystore::load_keystore(&file.data, &request.password, file.name)?;
        if &stored != cert {
            return Err(Error::internal(format!("{} doesn't hold the issued certificate", file.name)));
        }
    }
    cancel.check()?;

    reporter.stage(Stage::Write);
    let author_backup = new_author && author_p12.exists();
    files::write_files(&folder, &out, true, |note| reporter.note(note))?;
    for file in &out {
        reporter.note(Message::new("note.written").with("file", file.name));
    }
    if author_backup && folder.join(files::AUTHOR_BACKUP).exists() {
        reporter.note(Message::new("note.backup_author"));
    }
    reporter.note(Message::new("note.done").with("folder", files::display(&folder)));

    Ok(Summary {
        folder: files::display(&folder),
        files: out.iter().map(|file| file.name.to_string()).collect(),
        new_author,
        author_backup,
        author: author_cert.info(),
        distributor: distributor_cert.info(),
        duids: distributor_cert.device_ids(),
        nas_files: files::NAS_FILES.iter().map(|name| name.to_string()).collect(),
    })
}
