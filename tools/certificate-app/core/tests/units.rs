//! Protocol tests of the modules (like test/certificate/test_units.py).

mod common;

use std::io::Write;
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

use certificate_core::issuer::Issuer;
use certificate_core::keys::{self, Cert};
use certificate_core::login::{self, LoginServer, Token};
use certificate_core::testing::TestCa;
use certificate_core::{CancelToken, keystore, sdb};
use common::*;

// ---------------------------------------------------------------- sdb

fn read_duid(tv: &FakeSdbd) -> Result<String, certificate_core::Error> {
    sdb::read_duid("127.0.0.1", tv.port, Duration::from_secs(5))
}

#[test]
fn sdb_reads_duid_with_secure_protocol() {
    let tv = FakeSdbd::start(SdbdOptions::default());
    assert_eq!(read_duid(&tv).unwrap(), "ABCDEF123456");

    let received = tv.received.lock().unwrap();
    let handshake = &received[0];
    assert_eq!(handshake.0, sdb::CNXN);
    assert_eq!(handshake.1, 0x0010_0000, "Samsung's protocol version");
    assert_eq!(handshake.6, b"host::\0");
    let opened: Vec<&[u8]> = received.iter().filter(|p| p.0 == sdb::OPEN).map(|p| p.6.as_slice()).collect();
    assert_eq!(opened, [b"capability:\0".as_slice(), b"shell:0 getduid\0".as_slice()]);
}

#[test]
fn sdb_packets_have_valid_checksum_and_magic() {
    let tv = FakeSdbd::start(SdbdOptions::default());
    read_duid(&tv).unwrap();
    for (command, _, _, length, checksum, magic, payload) in tv.received.lock().unwrap().iter() {
        assert_eq!(*magic, command ^ 0xFFFF_FFFF);
        assert_eq!(*length as usize, payload.len());
        assert_eq!(*checksum, payload.iter().map(|&b| u32::from(b)).sum::<u32>());
    }
}

#[test]
fn sdb_acknowledges_writes_with_the_right_ids() {
    let tv = FakeSdbd::start(SdbdOptions::default());
    read_duid(&tv).unwrap();
    let received = tv.received.lock().unwrap();
    let okays: Vec<_> = received.iter().filter(|p| p.0 == sdb::OKAY).collect();
    assert!(!okays.is_empty());
    for packet in okays {
        assert!([1, 2].contains(&packet.1));
        assert!(packet.2 > 100);
    }
}

#[test]
fn sdb_old_tv_without_secure_protocol() {
    let tv = FakeSdbd::start(SdbdOptions {
        capability: "secure_protocol:disabled\n".into(),
        outputs: [("/opt/etc/duid-gadget 2.0 2> /dev/null".to_string(), "OLD123\n".to_string())].into(),
        ..Default::default()
    });
    assert_eq!(read_duid(&tv).unwrap(), "OLD123");
}

#[test]
fn sdb_auth_request_is_an_error() {
    let tv = FakeSdbd::start(SdbdOptions { auth: true, ..Default::default() });
    assert!(read_duid(&tv).unwrap_err().to_string().contains("key authentication"));
}

#[test]
fn sdb_refused_service_is_an_error() {
    let tv = FakeSdbd::start(SdbdOptions { refuse: true, ..Default::default() });
    assert_eq!(read_duid(&tv).unwrap_err().to_string(), "The TV refused the 'capability' service");
}

#[test]
fn sdb_unreachable_tv_explains_host_pc_ip() {
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let err = sdb::read_duid("127.0.0.1", port, Duration::from_secs(2)).unwrap_err();
    assert_eq!(err.code(), "sdb.connect");
    assert!(err.to_string().contains("Host PC IP"), "{err}");
}

#[test]
fn sdb_silent_tv_times_out() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let _conn = listener.accept();
        std::thread::sleep(Duration::from_secs(3));
    });
    let err = sdb::read_duid("127.0.0.1", port, Duration::from_millis(500)).unwrap_err();
    assert_eq!(err.to_string(), "The TV didn't answer in time");
}

// ---------------------------------------------------------------- login

/// Run a login; `request` gets the callback URL (on 127.0.0.1).
fn run_login(request: impl FnOnce(&str), timeout: Duration) -> Result<Token, certificate_core::Error> {
    let server = LoginServer::bind(login::PORTS).unwrap();
    let url = server.url(login::LOGIN_URL);
    let query = url.split_once('?').unwrap().1;
    assert!(query.starts_with("serviceID=v285zxnl3h&actionID=StartOAuth2&accessToken=Y&redirect_uri="));
    let redirect = login::unquote(query.split("redirect_uri=").nth(1).unwrap());
    assert_eq!(redirect, format!("http://localhost:{}/signin/callback", server.port()));
    assert!(login::PORTS.contains(&server.port()));

    let handle = std::thread::spawn(move || server.wait(timeout, &CancelToken::new()));
    request(&redirect.replace("localhost", "127.0.0.1"));
    handle.join().unwrap()
}

#[test]
fn login_via_form_post() {
    let token = run_login(
        |callback| {
            let (status, body) = http_request("POST", callback, Some(&format!("code={}", login::quote(TOKEN))));
            assert_eq!(status, 200);
            assert!(body.contains("Login successful"));
        },
        Duration::from_secs(10),
    )
    .unwrap();
    assert_eq!(token.user_id, "user-42");
    assert_eq!(token.email, "user@example.com");
}

#[test]
fn login_via_query_and_other_paths_ignored() {
    let token = run_login(
        |callback| {
            let base = callback.rsplit_once("/signin/callback").unwrap().0;
            assert_eq!(http_request("GET", &format!("{base}/favicon.ico"), None).0, 404);
            assert_eq!(http_request("PUT", callback, Some("x")).0, 501);
            let (status, _) = http_request("GET", &format!("{callback}?code={}", login::quote(TOKEN)), None);
            assert_eq!(status, 200);
        },
        Duration::from_secs(10),
    )
    .unwrap();
    assert_eq!(token.access_token, "token-123");
}

#[test]
fn bad_callback_fails_the_login() {
    let err = run_login(
        |callback| assert_eq!(http_request("POST", callback, Some("code=garbage")).0, 400),
        Duration::from_secs(10),
    )
    .unwrap_err();
    assert!(err.to_string().contains("Unexpected login answer"));
}

#[test]
fn callback_without_code_fails_the_login() {
    let err = run_login(
        |callback| assert_eq!(http_request("POST", callback, Some("state=1")).0, 400),
        Duration::from_secs(10),
    )
    .unwrap_err();
    assert_eq!(err.code(), "login.no_code");
}

#[test]
fn login_timeout() {
    let err = run_login(|_| {}, Duration::from_secs(1)).unwrap_err();
    assert_eq!(err.to_string(), "No login within 0 minutes");
}

#[test]
fn idle_connections_dont_block_the_callback() {
    let started = Instant::now();
    let token = run_login(
        |callback| {
            let host = callback.strip_prefix("http://").unwrap().split('/').next().unwrap().to_string();
            // Browser preconnects: open, send nothing / half a request, keep them open
            let idle: Vec<TcpStream> = (0..4).map(|_| TcpStream::connect(&host).unwrap()).collect();
            let mut half = TcpStream::connect(&host).unwrap();
            half.write_all(b"POST /signin/callback HTTP/1.1\r\nContent-Length: 100\r\n\r\ncode=").unwrap();
            let (status, _) = http_request("POST", callback, Some(&format!("code={}", login::quote(TOKEN))));
            assert_eq!(status, 200);
            drop(idle);
            drop(half);
        },
        Duration::from_secs(30),
    )
    .unwrap();
    assert_eq!(token.user_id, "user-42");
    assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
}

#[test]
fn login_cancel() {
    let server = LoginServer::bind(login::PORTS).unwrap();
    let cancel = CancelToken::new();
    let other = cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        other.cancel();
    });
    assert!(server.wait(Duration::from_secs(30), &cancel).unwrap_err().is_cancelled());
}

/// A free range of ports: an ephemeral port and the next ones.
fn free_ports() -> std::ops::RangeInclusive<u16> {
    loop {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        if port < 60000 && (port..port + 3).all(|p| TcpListener::bind((Ipv4Addr::LOCALHOST, p)).is_ok()) {
            return port..=port + 2;
        }
    }
}

#[test]
fn a_busy_port_is_skipped() {
    let ports = free_ports();
    let _busy = TcpListener::bind((Ipv4Addr::LOCALHOST, *ports.start())).unwrap();
    let server = LoginServer::bind(ports.clone()).unwrap();
    assert_eq!(server.port(), ports.start() + 1);

    // a second copy of the app takes the next one
    let second = LoginServer::bind(ports.clone()).unwrap();
    assert_eq!(second.port(), ports.start() + 2);

    let err = LoginServer::bind(ports).err().unwrap();
    assert_eq!(err.code(), "login.no_port");
}

#[test]
fn a_port_busy_on_ipv6_or_all_interfaces_is_skipped() {
    let ports = free_ports();
    // Another program listening on all interfaces
    let Ok(_busy) = TcpListener::bind(("0.0.0.0", *ports.start())) else { return };
    let server = LoginServer::bind(ports.clone()).unwrap();
    assert_eq!(server.port(), ports.start() + 1);
}

// ---------------------------------------------------------------- issuer

fn token() -> Token {
    Token { access_token: "token-123".into(), user_id: "user-42".into(), email: "user@example.com".into() }
}

fn issuer(samsung: &FakeSamsung) -> Issuer {
    Issuer::new(&samsung.url, false, Duration::from_secs(10)).unwrap()
}

#[test]
fn issuer_author_request() {
    let samsung = FakeSamsung::start();
    let csr = keys::author_request(&keys::new_key().unwrap(), "J").unwrap();
    let pem = issuer(&samsung).request_author(&token(), &csr, &CancelToken::new()).unwrap();
    assert!(pem.contains("BEGIN CERTIFICATE"));

    let request = &samsung.requests.lock().unwrap()[0];
    assert_eq!(request.path, "/apis/v3/authors");
    assert_eq!(
        request.fields,
        [("access_token", "token-123"), ("platform", "VD"), ("user_id", "user-42")]
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    );
    let part = &request.files["csr"];
    assert_eq!(part.file_name.as_deref(), Some("author.csr"));
    assert_eq!(part.content_type.as_deref(), Some("application/octet-stream"));
    assert_eq!(String::from_utf8(part.data.clone()).unwrap().trim(), csr.trim());
    assert!(request.user_agent.as_deref().unwrap_or_default().starts_with("jellyfin-tizen-certificate/"));
}

#[test]
fn issuer_distributor_requests() {
    let samsung = FakeSamsung::start();
    let csr = keys::distributor_request(&keys::new_key().unwrap(), &["AAA".into()]).unwrap();
    let (profile, pem) = issuer(&samsung).request_distributor(&token(), &csr, &CancelToken::new()).unwrap();
    assert_eq!(profile, PROFILE_XML);
    assert!(pem.contains("BEGIN CERTIFICATE"));

    let requests = samsung.requests.lock().unwrap();
    let (v1, v3) = (&requests[0], &requests[1]);
    assert_eq!(v1.path, "/apis/v1/distributors");
    let keys_of = |r: &Recorded| r.fields.keys().cloned().collect::<Vec<_>>();
    assert_eq!(keys_of(v1), ["access_token", "developer_type", "platform", "privilege_level", "user_id"]);
    assert_eq!(v1.fields["privilege_level"], "Public");
    assert_eq!(v1.fields["developer_type"], "Individual");
    assert_eq!(v1.fields["platform"], "VD");
    assert_eq!(v3.path, "/apis/v3/distributors");
    assert!(!v3.fields.contains_key("platform"));
    assert_eq!(v1.files["csr"].file_name.as_deref(), Some("distributor.csr"));
    assert_eq!(v1.files["csr"].data, v3.files["csr"].data);
}

#[test]
fn issuer_rate_limit() {
    let samsung = FakeSamsung::start();
    samsung.set(|b| b.status = 403);
    let csr = keys::author_request(&keys::new_key().unwrap(), "J").unwrap();
    let err = issuer(&samsung).request_author(&token(), &csr, &CancelToken::new()).unwrap_err();
    assert!(err.to_string().contains("too many requests"));
}

#[test]
fn issuer_http_error() {
    let samsung = FakeSamsung::start();
    samsung.set(|b| b.status = 500);
    let csr = keys::author_request(&keys::new_key().unwrap(), "J").unwrap();
    let err = issuer(&samsung).request_author(&token(), &csr, &CancelToken::new()).unwrap_err();
    assert_eq!(err.to_string(), "Samsung answered HTTP 500 to /apis/v3/authors: REQUEST_REFUSED: refused");
}

#[test]
fn issuer_rejected_token_is_a_login_error() {
    let samsung = FakeSamsung::start();
    samsung.set(|b| {
        b.status = 401;
        b.status_body = r#"{"error": {"code": "UNAUTHORIZED", "message": "Invalid access token"}}"#.into();
    });
    let csr = keys::author_request(&keys::new_key().unwrap(), "J").unwrap();
    let err = issuer(&samsung).request_author(&token(), &csr, &CancelToken::new()).unwrap_err();
    assert_eq!(
        err.to_string(),
        "Samsung didn't accept the login (HTTP 401: UNAUTHORIZED: Invalid access token): issue again and log in"
    );
    samsung.set(|b| b.status_body = String::new());
    let err = issuer(&samsung).request_author(&token(), &csr, &CancelToken::new()).unwrap_err();
    assert_eq!(err.code(), "http.unauthorized_plain");
}

#[test]
fn issuer_device_profile_must_be_xml() {
    let samsung = FakeSamsung::start();
    samsung.set(|b| b.profile = r#"{"error": {"code": "E2", "message": "No profile"}}"#.into());
    let csr = keys::distributor_request(&keys::new_key().unwrap(), &["AAA".into()]).unwrap();
    let err = issuer(&samsung).request_distributor(&token(), &csr, &CancelToken::new()).unwrap_err();
    assert_eq!(err.to_string(), "Samsung answered without a device profile to /apis/v1/distributors: E2: No profile");
    assert_eq!(samsung.paths(), ["/apis/v1/distributors"], "no distributor certificate after a bad profile");
}

#[test]
fn issuer_empty_answer() {
    let samsung = FakeSamsung::start();
    samsung.set(|b| b.empty = true);
    let csr = keys::author_request(&keys::new_key().unwrap(), "J").unwrap();
    let err = issuer(&samsung).request_author(&token(), &csr, &CancelToken::new()).unwrap_err();
    assert_eq!(err.to_string(), "Empty answer from Samsung to /apis/v3/authors");
}

#[test]
fn issuer_unreachable() {
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let issuer = Issuer::new(&format!("http://127.0.0.1:{port}"), false, Duration::from_secs(5)).unwrap();
    let csr = keys::author_request(&keys::new_key().unwrap(), "J").unwrap();
    let err = issuer.request_author(&token(), &csr, &CancelToken::new()).unwrap_err();
    assert_eq!(err.code(), "http.unreachable");
    assert!(err.to_string().starts_with("Can't reach"), "{err}");
}

#[test]
fn issuer_tls_error_names_the_cause() {
    // A TLS server with a self-signed certificate is not trusted: plain bytes make the handshake fail
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let _ = stream.write_all(b"\x15\x03\x03\x00\x02\x02\x30");
        }
    });
    let issuer = Issuer::new(&format!("https://127.0.0.1:{port}"), false, Duration::from_secs(5)).unwrap();
    let csr = keys::author_request(&keys::new_key().unwrap(), "J").unwrap();
    let err = issuer.request_author(&token(), &csr, &CancelToken::new()).unwrap_err();
    assert_eq!(err.code(), "http.tls", "{err}");
    let text = err.to_string();
    assert!(text.find("antivirus").unwrap() < text.find("Don't verify").unwrap(), "{text}");
}

#[test]
fn issuer_cancel_stops_waiting() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let _held: Vec<_> = listener.incoming().take(1).collect();
        std::thread::sleep(Duration::from_secs(10));
    });
    let issuer = Issuer::new(&format!("http://127.0.0.1:{port}"), false, Duration::from_secs(30)).unwrap();
    let csr = keys::author_request(&keys::new_key().unwrap(), "J").unwrap();
    let cancel = CancelToken::new();
    let other = cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        other.cancel();
    });
    let started = Instant::now();
    assert!(issuer.request_author(&token(), &csr, &cancel).unwrap_err().is_cancelled());
    assert!(started.elapsed() < Duration::from_secs(5));
}

// ---------------------------------------------------------------- keys and keystores

#[test]
fn check_issued_cases() {
    let key = keys::new_key().unwrap();
    let ca = TestCa::new("CA").unwrap();
    let csr = keys::author_request(&key, "J").unwrap();

    let cert = keys::check_issued(&ca.issue(&csr, 365, None).unwrap(), &key, &ca.cert, "author").unwrap();
    assert_eq!(cert.subject(), "CN=J");

    let other = TestCa::new("Other").unwrap().issue(&csr, 365, None).unwrap();
    assert!(keys::check_issued(&other, &key, &ca.cert, "author").unwrap_err().to_string().contains("unexpected CA"));

    // Same issuer name, another CA key: the signature check catches it
    let impostor = TestCa::new("CA").unwrap().issue(&csr, 365, None).unwrap();
    assert_eq!(keys::check_issued(&impostor, &key, &ca.cert, "author").unwrap_err().code(), "issued.unexpected_ca");

    let other_key = keys::new_key().unwrap().to_public_key();
    let foreign = ca.issue(&csr, 365, Some(&other_key)).unwrap();
    assert!(keys::check_issued(&foreign, &key, &ca.cert, "author").unwrap_err().to_string().contains("another key"));

    let err = keys::check_issued("Error 42", &key, &ca.cert, "author").unwrap_err();
    assert_eq!(err.to_string(), "Samsung answered without a author certificate: Error 42");
}

#[test]
fn csr_contents() {
    let key = keys::new_key().unwrap();
    let author = keys::author_request(&key, "Jellyfin").unwrap();
    assert!(author.starts_with("-----BEGIN CERTIFICATE REQUEST-----\n"));
    assert!(author.ends_with("-----END CERTIFICATE REQUEST-----\n"));
    assert!(keys::verify_request(&author));

    let ca = TestCa::new("CA").unwrap();
    let distributor = keys::distributor_request(&key, &["AAA".into(), "BBB".into()]).unwrap();
    assert!(keys::verify_request(&distributor));
    let cert = Cert::from_pem(&ca.issue(&distributor, 30, None).unwrap()).unwrap();
    assert_eq!(cert.subject(), "CN=TizenSDK");
    assert_eq!(cert.device_ids(), ["AAA", "BBB"]);
    assert!(Cert::from_pem(&ca.issue(&author, 30, None).unwrap()).unwrap().device_ids().is_empty());
}

#[test]
fn keystore_round_trip_and_legacy_encryption() {
    let key = keys::new_key().unwrap();
    let ca = TestCa::new("CA").unwrap();
    let cert = Cert::from_pem(&ca.issue(&keys::author_request(&key, "J").unwrap(), 365, None).unwrap()).unwrap();
    let data = keystore::keystore("author", &key, &cert, &ca.cert, "Passw0rd!").unwrap();

    let (loaded_key, loaded_cert) = keystore::load_keystore(&data, "Passw0rd!", "author.p12").unwrap();
    assert_eq!(loaded_key, key);
    assert_eq!(loaded_cert, cert);
    assert_eq!(
        keystore::load_keystore(&data, "wrong", "author.p12").unwrap_err().to_string(),
        "Wrong password for the existing keystore author.p12"
    );

    // PBE-SHA1-3DES (1.2.840.113549.1.12.1.3) instead of PBES2, readable by the Java of the Tizen CLI
    assert!(keystore::uses_legacy_encryption(&data));
    assert_eq!(keystore::mac_iterations(&data), Some(2048));

    // The CA is in the keystore, with the friendly name and local key id of the Python tool
    let archive = p12_keystore::Pkcs12Archive::from_pkcs12(&data, "Passw0rd!").unwrap();
    assert_eq!(archive.certs.len(), 2);
    assert_eq!(archive.certs[0].friendly_name.as_deref(), Some("author"));
    assert!(archive.certs[0].local_key_id.is_some());
    assert_eq!(archive.certs[1].cert.as_der(), ca.cert.der());
    assert_eq!(archive.certs[1].friendly_name, None);
    assert_eq!(archive.certs[1].local_key_id, None);
    assert_eq!(archive.keys[0].friendly_name.as_deref(), Some("author"));
    assert_eq!(archive.keys[0].local_key_id.as_ref().map(|id| id.0.clone()), archive.certs[0].local_key_id);
}

#[test]
fn reads_keystores_of_the_python_tool_and_openssl() {
    let expected = Cert::from_pem(include_str!("data/python-tool-cert.pem")).unwrap();
    for (name, data) in [
        ("python-tool.pfx", include_bytes!("data/python-tool.pfx").as_slice()),
        ("openssl-legacy-rc2.pfx", include_bytes!("data/openssl-legacy-rc2.pfx").as_slice()),
        ("openssl-aes.pfx", include_bytes!("data/openssl-aes.pfx").as_slice()),
    ] {
        let (key, cert) = keystore::load_keystore(data, "Passw0rd!", name).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(cert, expected, "{name}");
        assert_eq!(cert.public_key().unwrap(), key.to_public_key(), "{name}");
        assert_eq!(
            keystore::load_keystore(data, "Wrong123", name).unwrap_err().code(),
            "keystore.wrong_password",
            "{name}"
        );
    }
    assert_eq!(keystore::load_keystore(b"not a keystore", "x", "x.p12").unwrap_err().code(), "keystore.read");
}
