//! End-to-end tests of `issue` against a fake Samsung service and login (like test/certificate/test_cli.py).

mod common;

use std::path::Path;
use std::time::{Duration, Instant};

use certificate_core::files::{
    self, AUTHOR_BACKUP, AUTHOR_CRT, AUTHOR_P12, DEVICE_PROFILE, DISTRIBUTOR_CRT, DISTRIBUTOR_P12, PASSWORDS,
};
use certificate_core::keys::Cert;
use certificate_core::{CancelToken, IssueRequest, Stage, Summary, keystore, sdb};
use common::*;

struct Env {
    samsung: FakeSamsung,
    out: std::path::PathBuf,
}

impl Env {
    fn new(name: &str) -> Self {
        Self { samsung: FakeSamsung::start(), out: temp_dir(name).join("certs") }
    }

    fn request(&self, duids: &[&str]) -> IssueRequest {
        IssueRequest {
            folder: self.out.display().to_string(),
            duids: duids.iter().map(|d| d.to_string()).collect(),
            author_name: "Jellyfin".into(),
            new_author: false,
            password: PASSWORD.into(),
            password_repeat: Some(PASSWORD.into()),
            insecure: false,
        }
    }

    fn run(
        &self,
        request: &IssueRequest,
        token: Option<&str>,
    ) -> (Result<Summary, certificate_core::Error>, TestReporter) {
        let reporter = TestReporter::new(token);
        let result = certificate_core::issue(request, &self.samsung.service(), &reporter, &CancelToken::new());
        (result, reporter)
    }

    fn ok(&self, request: &IssueRequest) -> (Summary, TestReporter) {
        let (result, reporter) = self.run(request, Some(TOKEN));
        match result {
            Ok(summary) => (summary, reporter),
            Err(err) => panic!("{err}\n{}", reporter.text()),
        }
    }

    fn keystore(&self, name: &str, password: &str) -> (rsa::PrivateKey, Cert) {
        keystore::load_keystore(&std::fs::read(self.out.join(name)).unwrap(), password, name).unwrap()
    }
}

fn duids_of(dir: &Path, password: &str) -> Vec<String> {
    let data = std::fs::read(dir.join(DISTRIBUTOR_P12)).unwrap();
    keystore::load_keystore(&data, password, DISTRIBUTOR_P12).unwrap().1.device_ids()
}

#[test]
fn creates_author_and_distributor() {
    let env = Env::new("create");
    let mut request = env.request(&["tv1-duid"]);
    request.author_name = "My Name".into();
    let (summary, reporter) = env.ok(&request);

    assert_eq!(
        file_names(&env.out),
        [AUTHOR_CRT, AUTHOR_P12, DEVICE_PROFILE, DISTRIBUTOR_CRT, DISTRIBUTOR_P12, PASSWORDS]
    );

    let (key, cert) = env.keystore(AUTHOR_P12, PASSWORD);
    assert_eq!(cert.subject(), "CN=My Name");
    assert_eq!(cert.public_key().unwrap(), key.to_public_key());
    assert!(cert.is_issued_by(&env.samsung.author_ca.cert));

    let (_, cert) = env.keystore(DISTRIBUTOR_P12, PASSWORD);
    assert_eq!(cert.device_ids(), ["TV1-DUID"]);
    assert!(cert.is_issued_by(&env.samsung.distributor_ca.cert));

    assert_eq!(std::fs::read_to_string(env.out.join(DEVICE_PROFILE)).unwrap(), PROFILE_XML);
    assert_eq!(std::fs::read_to_string(env.out.join(PASSWORDS)).unwrap(), format!("CERT_PASSWORD={PASSWORD}\n"));
    let author_crt = Cert::load(&env.out.join(AUTHOR_CRT)).unwrap();
    assert_eq!(author_crt, env.keystore(AUTHOR_P12, PASSWORD).1);
    assert_eq!(Cert::load(&env.out.join(DISTRIBUTOR_CRT)).unwrap(), cert);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for name in [AUTHOR_P12, DISTRIBUTOR_P12, PASSWORDS] {
            let mode = std::fs::metadata(env.out.join(name)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "{name}");
        }
    }

    assert_eq!(env.samsung.paths(), ["/apis/v3/authors", "/apis/v1/distributors", "/apis/v3/distributors"]);
    assert_eq!(reporter.logins(), 1);
    assert_eq!(*reporter.browser.statuses.lock().unwrap(), [200]);
    let text = reporter.text();
    assert!(text.contains("Logged in as user@example.com"), "{text}");
    assert!(text.contains("TVs in the distributor certificate: TV1-DUID"), "{text}");
    assert!(!text.contains(PASSWORD), "the password is not shown");
    assert!(!text.contains("token-123"), "the token is not shown");
    assert_eq!(
        *reporter.stages.lock().unwrap(),
        [Stage::Prepare, Stage::Login, Stage::Author, Stage::Distributor, Stage::Write]
    );

    assert!(summary.new_author && !summary.author_backup);
    assert_eq!(summary.duids, ["TV1-DUID"]);
    assert_eq!(summary.files, [AUTHOR_P12, AUTHOR_CRT, DISTRIBUTOR_P12, DISTRIBUTOR_CRT, DEVICE_PROFILE, PASSWORDS]);
    assert_eq!(summary.nas_files, [AUTHOR_P12, DISTRIBUTOR_P12, DISTRIBUTOR_CRT, DEVICE_PROFILE, PASSWORDS]);
    assert_eq!(summary.author.subject, "CN=My Name");
    assert!(!summary.distributor.expired);
    assert_eq!(summary.folder, env.out.display().to_string());

    // The login URL
    let url = reporter.urls.lock().unwrap()[0].clone();
    assert!(url.starts_with("https://account.samsung.com/mobile/account/check.do?serviceID=v285zxnl3h&actionID=StartOAuth2&accessToken=Y&redirect_uri=http%3A%2F%2Flocalhost%3A"), "{url}");
    assert!(url.ends_with("%2Fsignin%2Fcallback"), "{url}");
}

#[test]
fn adding_a_tv_keeps_the_author_and_the_old_duids() {
    let env = Env::new("add");
    env.ok(&env.request(&["TV1"]));
    let author = std::fs::read(env.out.join(AUTHOR_P12)).unwrap();
    env.samsung.requests.lock().unwrap().clear();

    let mut request = env.request(&["TV2"]);
    request.password_repeat = None; // only the password of the existing author
    let (summary, reporter) = env.ok(&request);

    assert_eq!(std::fs::read(env.out.join(AUTHOR_P12)).unwrap(), author, "the author keystore is untouched");
    assert_eq!(env.samsung.paths(), ["/apis/v1/distributors", "/apis/v3/distributors"]);
    assert_eq!(duids_of(&env.out, PASSWORD), ["TV1", "TV2"]);
    assert!(!summary.new_author);
    assert!(!summary.files.contains(&AUTHOR_P12.to_string()));
    assert!(reporter.has_note("note.keep_author") && reporter.has_note("note.old_duids"));
}

#[test]
fn existing_duids_come_from_distributor_p12_when_the_crt_is_missing() {
    let env = Env::new("p12duids");
    env.ok(&env.request(&["TV1", "TV2"]));
    std::fs::remove_file(env.out.join(DISTRIBUTOR_CRT)).unwrap();
    assert!(files::inspect(&env.out).duids_need_password);

    env.ok(&env.request(&["TV3"]));
    assert_eq!(duids_of(&env.out, PASSWORD), ["TV1", "TV2", "TV3"]);
}

#[test]
fn adding_a_tv_with_the_files_from_the_nas() {
    // The certificate folder is gone, the NAS has its files: copied back, a TV is added
    let env = Env::new("fromnas");
    env.ok(&env.request(&["TV1"]));
    let nas = temp_dir("nas");
    for name in files::NAS_FILES {
        std::fs::copy(env.out.join(name), nas.join(name)).unwrap();
    }
    let author = std::fs::read(nas.join(AUTHOR_P12)).unwrap();
    let mut request = env.request(&["TV2"]);
    request.folder = nas.display().to_string();
    request.password_repeat = None;
    env.ok(&request);
    assert_eq!(std::fs::read(nas.join(AUTHOR_P12)).unwrap(), author);
    assert_eq!(duids_of(&nas, PASSWORD), ["TV1", "TV2"]);
}

#[test]
fn a_new_author_is_announced_with_the_absolute_path() {
    let env = Env::new("announce");
    let (_, reporter) = env.ok(&env.request(&["TV1"]));
    let note = reporter.notes.lock().unwrap().iter().find(|n| n.code() == "note.new_author").cloned().unwrap();
    assert_eq!(note.param("folder"), Some(env.out.display().to_string().as_str()));
    assert!(note.text().contains("NEW author certificate"), "{}", note.text());
}

#[test]
fn author_without_distributor_warns_that_the_tvs_are_unknown() {
    let env = Env::new("unknown");
    env.ok(&env.request(&["TV1"]));
    std::fs::remove_file(env.out.join(DISTRIBUTOR_CRT)).unwrap();
    std::fs::remove_file(env.out.join(DISTRIBUTOR_P12)).unwrap();
    assert!(files::inspect(&env.out).tvs_unknown);

    let mut request = env.request(&["TV2"]);
    request.password_repeat = None;
    let (_, reporter) = env.ok(&request);
    assert!(reporter.has_note("note.tvs_unknown"));
    assert_eq!(duids_of(&env.out, PASSWORD), ["TV2"]);

    // Nothing to keep and nothing given: stops before anything else
    std::fs::remove_file(env.out.join(DISTRIBUTOR_CRT)).unwrap();
    std::fs::remove_file(env.out.join(DISTRIBUTOR_P12)).unwrap();
    assert_eq!(env.run(&env.request(&[]), Some(TOKEN)).0.unwrap_err().code(), "duid.none");
}

#[test]
fn new_author_keeps_the_tvs_of_the_crt() {
    // A new password doesn't open distributor.p12, but distributor.crt still tells the TVs
    let env = Env::new("crttvs");
    env.ok(&env.request(&["TV1", "TV2"]));
    let mut request = env.request(&["TV3"]);
    request.new_author = true;
    request.password = "OtherPassw0rd".into();
    request.password_repeat = Some("OtherPassw0rd".into());
    let (_, reporter) = env.ok(&request);
    assert!(reporter.has_note("note.p12_other_password"));
    assert!(reporter.has_note("note.replace_author"));
    assert_eq!(duids_of(&env.out, "OtherPassw0rd"), ["TV1", "TV2", "TV3"]);
}

#[test]
fn an_unreadable_crt_without_p12_is_an_error() {
    let env = Env::new("badcrt");
    env.ok(&env.request(&["TV1"]));
    std::fs::write(env.out.join(DISTRIBUTOR_CRT), b"garbage").unwrap();
    std::fs::rename(env.out.join(DISTRIBUTOR_P12), env.out.join("moved.p12")).unwrap();
    let mut request = env.request(&["TV2"]);
    request.password_repeat = None;
    let err = env.run(&request, Some(TOKEN)).0.unwrap_err();
    assert_eq!(err.code(), "distributor.unreadable");

    // With distributor.p12 back the TVs come from it
    std::fs::rename(env.out.join("moved.p12"), env.out.join(DISTRIBUTOR_P12)).unwrap();
    let (_, reporter) = env.ok(&request);
    assert!(reporter.has_note("note.crt_unreadable"));
    assert_eq!(duids_of(&env.out, PASSWORD), ["TV1", "TV2"]);
}

#[test]
fn distributor_p12_with_another_password_is_an_error() {
    let env = Env::new("p12password");
    env.ok(&env.request(&["TV1"]));
    std::fs::remove_file(env.out.join(DISTRIBUTOR_CRT)).unwrap();
    let before = snapshot(&env.out);
    env.samsung.requests.lock().unwrap().clear();

    let mut request = env.request(&["TV2"]);
    request.new_author = true;
    request.password = "OtherPassw0rd".into();
    request.password_repeat = Some("OtherPassw0rd".into());
    let (result, reporter) = env.run(&request, Some(TOKEN));

    assert_eq!(result.unwrap_err().code(), "keystore.distributor_password");
    assert_eq!(reporter.logins(), 0);
    assert!(env.samsung.paths().is_empty());
    assert_eq!(snapshot(&env.out), before);
}

#[test]
fn wrong_password_for_the_existing_author() {
    let env = Env::new("wrongpw");
    env.ok(&env.request(&["TV1"]));
    let before = snapshot(&env.out);
    env.samsung.requests.lock().unwrap().clear();

    let mut request = env.request(&["TV2"]);
    request.password = "Other1234".into();
    let (result, reporter) = env.run(&request, Some(TOKEN));

    let err = result.unwrap_err();
    assert!(err.to_string().starts_with("Wrong password"), "{err}");
    assert!(env.samsung.paths().is_empty(), "nothing is requested");
    assert_eq!(reporter.logins(), 0, "no second login");
    assert_eq!(snapshot(&env.out), before, "nothing changed");
}

#[test]
fn new_author_replaces_and_keeps_a_backup() {
    let env = Env::new("newauthor");
    env.ok(&env.request(&["TV1"]));
    let old = std::fs::read(env.out.join(AUTHOR_P12)).unwrap();

    let mut request = env.request(&[]);
    request.new_author = true;
    request.password = "NewPassw0rd".into();
    request.password_repeat = Some("NewPassw0rd".into());
    let (summary, _) = env.ok(&request);

    assert_eq!(std::fs::read(env.out.join(AUTHOR_BACKUP)).unwrap(), old);
    assert_ne!(std::fs::read(env.out.join(AUTHOR_P12)).unwrap(), old);
    env.keystore(AUTHOR_P12, "NewPassw0rd");
    assert_eq!(duids_of(&env.out, "NewPassw0rd"), ["TV1"]);
    assert!(summary.new_author && summary.author_backup);
    assert!(!file_names(&env.out).iter().any(|n| n.ends_with(".tmp")));
}

#[test]
fn weak_or_mismatched_password_is_rejected_before_login() {
    let env = Env::new("weak");
    let cases = [
        ("short1A", "password.rules"),
        ("alllowercase1", "password.rules"),
        ("ALLUPPER123", "password.rules"),
        ("NoDigitsHere", "password.rules"),
        ("With space1A", "password.charset"),
        ("Пароль123a", "password.rules"),
        ("Passw0rd=", "password.trailing_equals"),
    ];
    for (password, code) in cases {
        let mut request = env.request(&["TV1"]);
        request.password = password.into();
        request.password_repeat = Some(password.into());
        let (result, reporter) = env.run(&request, Some(TOKEN));
        let err = result.unwrap_err();
        assert_eq!(err.code(), code, "{password}");
        assert!(err.to_string().to_lowercase().contains("password"));
        assert_eq!(reporter.logins(), 0);
    }

    let mut request = env.request(&["TV1"]);
    request.password_repeat = Some("Jellyf1n?".into());
    assert_eq!(env.run(&request, Some(TOKEN)).0.unwrap_err().code(), "password.mismatch");
    request.password_repeat = None;
    assert_eq!(env.run(&request, Some(TOKEN)).0.unwrap_err().code(), "password.mismatch");

    assert!(file_names(&env.out).is_empty());
    assert!(env.samsung.paths().is_empty());
}

#[test]
fn invalid_author_name() {
    let env = Env::new("name");
    for name in ["", "  ", &"x".repeat(65)] {
        let mut request = env.request(&["TV1"]);
        request.author_name = name.to_string();
        assert_eq!(env.run(&request, Some(TOKEN)).0.unwrap_err().code(), "name.invalid");
    }
}

#[test]
fn no_tv_given() {
    let env = Env::new("notv");
    let (result, reporter) = env.run(&env.request(&[]), Some(TOKEN));
    let err = result.unwrap_err();
    assert!(err.to_string().starts_with("No TV given"), "{err}");
    assert_eq!(reporter.logins(), 0);
}

#[test]
fn invalid_duid() {
    let env = Env::new("badduid");
    let err = env.run(&env.request(&["bad duid"]), Some(TOKEN)).0.unwrap_err();
    assert!(err.to_string().contains("Invalid DUID"), "{err}");
}

#[test]
fn too_many_duids() {
    let env = Env::new("many");
    let many: Vec<String> = (0..51).map(|i| format!("TV{i}")).collect();
    let refs: Vec<&str> = many.iter().map(String::as_str).collect();
    assert_eq!(env.run(&env.request(&refs), Some(TOKEN)).0.unwrap_err().code(), "duid.too_many");
}

#[test]
fn duid_from_the_tv() {
    let tv = FakeSdbd::start(SdbdOptions {
        outputs: [("0 getduid".to_string(), "TVDUID42\n".to_string())].into(),
        ..Default::default()
    });
    let duid = sdb::read_duid("127.0.0.1", tv.port, Duration::from_secs(5)).unwrap();
    assert_eq!(duid, "TVDUID42");

    let env = Env::new("sdb");
    env.ok(&env.request(&[&duid]));
    assert_eq!(duids_of(&env.out, PASSWORD), ["TVDUID42"]);
}

#[test]
fn samsung_error_leaves_no_files() {
    let env = Env::new("403");
    env.samsung.set(|b| b.status = 403);
    let err = env.run(&env.request(&["TV1"]), Some(TOKEN)).0.unwrap_err();
    assert!(err.to_string().contains("too many requests"), "{err}");
    assert!(file_names(&env.out).is_empty());
}

#[test]
fn certificate_from_another_ca_is_rejected() {
    let env = Env::new("otherca");
    env.samsung.set(|b| b.wrong_issuer = true);
    let err = env.run(&env.request(&["TV1"]), Some(TOKEN)).0.unwrap_err();
    assert!(err.to_string().contains("unexpected CA"), "{err}");
    assert!(file_names(&env.out).is_empty());
}

#[test]
fn a_missing_tv_in_the_issued_certificate_is_rejected() {
    let env = Env::new("dropduid");
    env.samsung.set(|b| b.drop_last_duid = true);
    let err = env.run(&env.request(&["TV1", "TV2"]), Some(TOKEN)).0.unwrap_err();
    assert_eq!(err.code(), "issued.missing_duids");
    assert!(err.to_string().ends_with("TV2"), "{err}");
    assert!(file_names(&env.out).is_empty());
}

#[test]
fn a_device_profile_that_is_not_xml_is_rejected() {
    let env = Env::new("notxml");
    env.samsung.set(|b| b.profile = r#"{"error": "nope"}"#.into());
    let err = env.run(&env.request(&["TV1"]), Some(TOKEN)).0.unwrap_err();
    assert_eq!(err.code(), "profile.not_xml");
    assert!(err.to_string().ends_with("/apis/v1/distributors: nope"), "{err}");
    assert_eq!(env.samsung.paths(), ["/apis/v3/authors", "/apis/v1/distributors"]);
    assert!(file_names(&env.out).is_empty());
}

#[test]
fn a_truncated_answer_is_an_error() {
    let env = Env::new("truncated");
    env.samsung.set(|b| b.truncate = true);
    let err = env.run(&env.request(&["TV1"]), Some(TOKEN)).0.unwrap_err();
    assert_eq!(err.code(), "http.read", "{err}");
    assert!(file_names(&env.out).is_empty());
}

#[test]
fn expired_author_requires_a_new_one() {
    let env = Env::new("expired");
    env.samsung.set(|b| b.author_days = -1);
    env.ok(&env.request(&["TV1"]));
    assert!(files::inspect(&env.out).author.unwrap().expired);

    let err = env.run(&env.request(&["TV2"]), Some(TOKEN)).0.unwrap_err();
    assert_eq!(err.code(), "author.expired");
    assert!(err.to_string().contains("New author certificate"), "{err}");
}

#[test]
fn bad_login_answer() {
    let env = Env::new("badlogin");
    let (result, reporter) = env.run(&env.request(&["TV1"]), Some(r#"{"error": "denied"}"#));
    let err = result.unwrap_err();
    assert!(err.to_string().contains("Unexpected login answer"), "{err}");
    // the browser got its answer before `issue` returned
    let deadline = Instant::now() + Duration::from_secs(5);
    while reporter.browser.statuses.lock().unwrap().is_empty() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(*reporter.browser.statuses.lock().unwrap(), [400], "the browser gets an error page");
    assert!(env.samsung.paths().is_empty());
    assert!(file_names(&env.out).is_empty());
}

#[test]
fn cancel_while_waiting_for_the_login() {
    let env = Env::new("cancel");
    let reporter = TestReporter::new(None);
    let cancel = CancelToken::new();
    let other = cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(400));
        other.cancel();
    });
    let started = Instant::now();
    let result = certificate_core::issue(&env.request(&["TV1"]), &env.samsung.service(), &reporter, &cancel);
    assert!(result.unwrap_err().is_cancelled());
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(reporter.urls.lock().unwrap().len(), 1);
    assert!(file_names(&env.out).is_empty());
}

#[test]
fn a_folder_that_is_a_file_is_an_error() {
    let env = Env::new("notdir");
    std::fs::create_dir_all(env.out.parent().unwrap()).unwrap();
    std::fs::write(&env.out, b"x").unwrap();
    assert_eq!(env.run(&env.request(&["TV1"]), Some(TOKEN)).0.unwrap_err().code(), "folder.not_dir");
    let mut request = env.request(&["TV1"]);
    request.folder = "  ".into();
    assert_eq!(env.run(&request, Some(TOKEN)).0.unwrap_err().code(), "folder.empty");
}
