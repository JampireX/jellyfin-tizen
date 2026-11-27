//! The output folder: what is in it, and writing the files all or none (like `cli.write_files`): every
//! file to `<name>.tmp` first (secrets created owner-only on Unix), then each target is moved to
//! `<name>.previous` and the `.tmp` renamed over it, `passwords.env` last. If a rename fails, the
//! previous files are put back. Works on local disks and SMB shares such as `\\NAS\docker\jellyfin-tizen\certs`.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use crate::keys::{Cert, CertInfo};
use crate::message::{Error, Message, Result};

pub const AUTHOR_P12: &str = "author.p12";
pub const AUTHOR_CRT: &str = "author.crt";
pub const AUTHOR_BACKUP: &str = "author.p12.old";
pub const DISTRIBUTOR_P12: &str = "distributor.p12";
pub const DISTRIBUTOR_CRT: &str = "distributor.crt";
pub const DEVICE_PROFILE: &str = "device-profile.xml";
pub const PASSWORDS: &str = "passwords.env";

/// What goes to the NAS (see tools/dsm). distributor.crt isn't used there, but a later run reads the
/// TVs from it with any password.
pub const NAS_FILES: [&str; 5] = [AUTHOR_P12, DISTRIBUTOR_P12, DISTRIBUTOR_CRT, DEVICE_PROFILE, PASSWORDS];

const TMP_SUFFIX: &str = ".tmp";
/// Not `.bak`: that may be a backup of the user
const PREVIOUS_SUFFIX: &str = ".previous";
const RENAME_ATTEMPTS: u32 = 4;

/// The absolute path, without resolving links (a UNC path stays `\\server\share\...`).
pub fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

pub fn display(path: &Path) -> String {
    path.display().to_string()
}

/// The certificates already in a folder (read without the password).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderInfo {
    pub folder: String,
    pub exists: bool,
    pub author_p12: bool,
    /// From author.crt
    pub author: Option<CertInfo>,
    pub distributor_p12: bool,
    pub distributor_crt: bool,
    /// From distributor.crt (None if it's missing or can't be read)
    pub distributor: Option<CertInfo>,
    /// distributor.crt can't be read: the TVs come from distributor.p12, or are unknown
    pub distributor_crt_unreadable: bool,
    /// No readable distributor.crt: the TVs are read from distributor.p12 with the password
    pub duids_need_password: bool,
    /// author.p12 is there but no distributor certificate: the TVs of the old one are unknown
    pub tvs_unknown: bool,
}

pub fn inspect(folder: &Path) -> FolderInfo {
    let folder = absolute(folder);
    let author_p12 = folder.join(AUTHOR_P12).is_file();
    let distributor_p12 = folder.join(DISTRIBUTOR_P12).is_file();
    let distributor_crt = folder.join(DISTRIBUTOR_CRT).is_file();
    let author = Cert::load(&folder.join(AUTHOR_CRT)).map(|cert| cert.info());
    let distributor = Cert::load(&folder.join(DISTRIBUTOR_CRT)).map(|cert| cert.info());

    FolderInfo {
        folder: display(&folder),
        exists: folder.is_dir(),
        author_p12,
        author,
        distributor_p12,
        distributor_crt,
        distributor_crt_unreadable: distributor_crt && distributor.is_none(),
        duids_need_password: distributor.is_none() && distributor_p12,
        tvs_unknown: author_p12 && !distributor_crt && !distributor_p12,
        distributor,
    }
}

/// Create the folder if needed and check that files can be written there.
pub fn prepare_folder(folder: &Path) -> Result<PathBuf> {
    let folder = absolute(folder);
    let name = display(&folder);

    if folder.exists() && !folder.is_dir() {
        return Err(Error::new("folder.not_dir").with("folder", &name));
    }
    fs::create_dir_all(&folder).map_err(|err| Error::new("folder.create").with("folder", &name).with("detail", err))?;

    let random: u64 = rand::random();
    let probe = folder.join(format!(".write-test-{random:016x}{TMP_SUFFIX}"));
    let written =
        OpenOptions::new().write(true).create_new(true).open(&probe).and_then(|mut file| file.write_all(b"ok"));
    let _ = fs::remove_file(&probe);
    written.map_err(|err| Error::new("folder.write").with("folder", &name).with("detail", err))?;

    Ok(folder)
}

/// A file to write.
pub struct OutFile {
    pub name: &'static str,
    pub data: Vec<u8>,
    /// Keys and the password: created with mode 0600 on Unix. On Windows the folder's permissions apply.
    pub secret: bool,
}

fn with_suffix(folder: &Path, name: &str, suffix: &str) -> PathBuf {
    folder.join(format!("{name}{suffix}"))
}

/// A new file, never through an existing file or link; secrets owner-only from the start.
fn create(path: &Path, data: &[u8], secret: bool) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if secret { 0o600 } else { 0o666 });
    }
    #[cfg(not(unix))]
    let _ = secret;

    let mut file = options.open(path)?;
    file.write_all(data)?;
    file.sync_all()
}

/// `rename` replaces the target (MoveFileEx with MOVEFILE_REPLACE_EXISTING on Windows). Retried briefly:
/// antivirus scanners and NAS indexers lock new files on Windows for a moment.
fn rename(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(test)]
    if tests::fails(from, to) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Access is denied"));
    }
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) if attempt + 1 >= RENAME_ATTEMPTS || err.kind() == io::ErrorKind::NotFound => return Err(err),
            Err(_) => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(150 * u64::from(attempt)));
            }
        }
    }
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Undo the renames: the messages for what couldn't be undone.
fn restore(replaced: &[(PathBuf, Option<PathBuf>)]) -> Vec<String> {
    let name = |path: &Path| path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut failed = Vec::new();
    for (target, backup) in replaced.iter().rev() {
        let undone = match backup {
            None => fs::remove_file(target)
                .or_else(|err| if err.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(err) }),
            Some(backup) => rename(backup, target),
        };
        if undone.is_err() {
            failed.push(match backup {
                Some(backup) => format!("rename {} to {}", name(backup), name(target)),
                None => format!("delete {}", name(target)),
            });
        }
    }
    failed
}

/// Write the files all or none, in the given order (`passwords.env` must be last: it must match the
/// keystores). With `keep_author_backup` the previous author.p12 is kept as author.p12.old. `note`
/// gets what is left over after a success (a `.previous` that couldn't be removed).
pub fn write_files(
    folder: &Path,
    files: &[OutFile],
    keep_author_backup: bool,
    mut note: impl FnMut(Message),
) -> Result<()> {
    let folder_name = display(folder);
    let tmps: Vec<PathBuf> = files.iter().map(|file| with_suffix(folder, file.name, TMP_SUFFIX)).collect();
    let remove_tmps = || {
        for tmp in &tmps {
            let _ = fs::remove_file(tmp);
        }
    };

    for file in files {
        let target = folder.join(file.name);
        if target.is_dir() {
            return Err(Error::new("file.is_dir").with("file", display(&target)));
        }
    }

    for (tmp, file) in tmps.iter().zip(files) {
        if let Err(err) = create(tmp, &file.data, file.secret) {
            remove_tmps();
            return Err(Error::new("files.write").with("folder", &folder_name).with("detail", err));
        }
    }

    let mut replaced: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();
    for (tmp, file) in tmps.iter().zip(files) {
        let target = folder.join(file.name);
        let step = (|| -> io::Result<()> {
            let mut backup = None;
            if exists(&target) {
                let previous = with_suffix(folder, file.name, PREVIOUS_SUFFIX);
                rename(&target, &previous)?;
                backup = Some(previous);
            }
            replaced.push((target.clone(), backup));
            rename(tmp, &target)
        })();
        if let Err(err) = step {
            let failed = restore(&replaced);
            remove_tmps();
            return Err(if failed.is_empty() {
                Error::new("files.write").with("folder", &folder_name).with("detail", err)
            } else {
                Error::new("files.mixed")
                    .with("folder", &folder_name)
                    .with("detail", err)
                    .with("failed", failed.join("; "))
            });
        }
    }

    for (target, backup) in &replaced {
        let Some(backup) = backup else { continue };
        let is_author = target.file_name().is_some_and(|name| name == AUTHOR_P12);
        let done = if is_author && keep_author_backup {
            rename(backup, &folder.join(AUTHOR_BACKUP))
        } else {
            fs::remove_file(backup)
        };
        if done.is_err() {
            let file = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            note(
                Message::new("note.previous_left")
                    .with("file", &file)
                    .with("backup", format!("{file}{PREVIOUS_SUFFIX}")),
            );
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    thread_local! {
        /// Make the rename of a `.tmp` to this file name fail (on this test's thread)
        pub(super) static FAIL_RENAME_TO: RefCell<Option<String>> = const { RefCell::new(None) };
    }

    pub(super) fn fails(from: &Path, to: &Path) -> bool {
        let tmp = from.extension().is_some_and(|ext| ext == "tmp");
        FAIL_RENAME_TO.with(|fail| tmp && fail.borrow().as_deref() == to.file_name().and_then(|n| n.to_str()))
    }

    fn temp_dir(name: &str) -> PathBuf {
        let random: u64 = rand::random();
        let dir = std::env::temp_dir().join(format!("certificate-core-{name}-{random:x}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn contents(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut entries: Vec<(String, Vec<u8>)> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap())
            .map(|e| {
                (e.file_name().to_string_lossy().into_owned(), fs::read(e.path()).unwrap_or_else(|_| b"<dir>".to_vec()))
            })
            .collect();
        entries.sort();
        entries
    }

    fn out(name: &'static str, data: &[u8], secret: bool) -> OutFile {
        OutFile { name, data: data.to_vec(), secret }
    }

    fn pairs(items: &[(&str, &[u8])]) -> Vec<(String, Vec<u8>)> {
        items.iter().map(|(n, d)| (n.to_string(), d.to_vec())).collect()
    }

    #[test]
    fn writes_all_keeps_the_old_author_and_replaces_leftovers() {
        let dir = temp_dir("write");
        fs::write(dir.join(AUTHOR_P12), b"old").unwrap();
        fs::write(dir.join("author.p12.tmp"), b"left by an interrupted run").unwrap();
        fs::write(dir.join(PASSWORDS), b"old pw").unwrap();
        fs::write(dir.join("passwords.env.bak"), b"a backup of the user").unwrap();
        let files = [out(AUTHOR_P12, b"new", true), out(PASSWORDS, b"CERT_PASSWORD=x\n", true)];
        write_files(&dir, &files, true, |_| panic!("no leftovers")).unwrap();

        assert_eq!(
            contents(&dir),
            pairs(&[
                (AUTHOR_P12, b"new"),
                (AUTHOR_BACKUP, b"old"),
                (PASSWORDS, b"CERT_PASSWORD=x\n"),
                ("passwords.env.bak", b"a backup of the user"),
            ])
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for name in [AUTHOR_P12, PASSWORDS] {
                assert_eq!(fs::metadata(dir.join(name)).unwrap().permissions().mode() & 0o777, 0o600, "{name}");
            }
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn without_backup_the_previous_files_are_removed() {
        let dir = temp_dir("nobackup");
        fs::write(dir.join(DISTRIBUTOR_P12), b"old").unwrap();
        write_files(&dir, &[out(DISTRIBUTOR_P12, b"new", true)], false, |_| {}).unwrap();
        assert_eq!(contents(&dir), pairs(&[(DISTRIBUTOR_P12, b"new")]));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failed_rename_restores_the_previous_files() {
        let dir = temp_dir("restore");
        for name in [AUTHOR_P12, DISTRIBUTOR_P12, PASSWORDS] {
            fs::write(dir.join(name), format!("old {name}")).unwrap();
        }
        let before = contents(&dir);
        let files = [
            out(AUTHOR_P12, b"new", true),
            out(AUTHOR_CRT, b"new", false),
            out(DISTRIBUTOR_P12, b"new", true),
            out(PASSWORDS, b"new", true),
        ];
        FAIL_RENAME_TO.with(|fail| *fail.borrow_mut() = Some(PASSWORDS.to_string()));
        let result = write_files(&dir, &files, true, |_| {});
        FAIL_RENAME_TO.with(|fail| *fail.borrow_mut() = None);

        let err = result.unwrap_err();
        assert_eq!(err.code(), "files.write");
        assert!(err.to_string().contains("Access is denied. Nothing was changed"), "{err}");
        assert_eq!(contents(&dir), before, "the old set, without .tmp, .previous or a new author.crt");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_folder_in_the_way_stops_before_writing() {
        let dir = temp_dir("dirway");
        fs::create_dir(dir.join(DISTRIBUTOR_P12)).unwrap();
        let err = write_files(&dir, &[out(AUTHOR_P12, b"new", true), out(DISTRIBUTOR_P12, b"new", true)], true, |_| {})
            .unwrap_err();
        assert_eq!(err.code(), "file.is_dir");
        assert!(err.to_string().ends_with("is a folder, not a file"), "{err}");
        assert_eq!(contents(&dir), pairs(&[(DISTRIBUTOR_P12, b"<dir>")]));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rollback_puts_back_what_was_replaced() {
        let dir = temp_dir("rollback");
        fs::write(dir.join(AUTHOR_P12), b"old author").unwrap();
        let replaced_target = dir.join(AUTHOR_P12);
        let previous = dir.join("author.p12.previous");
        fs::rename(&replaced_target, &previous).unwrap();
        fs::write(&replaced_target, b"new author").unwrap();
        fs::write(dir.join(AUTHOR_CRT), b"new crt").unwrap();
        let failed = restore(&[(replaced_target, Some(previous)), (dir.join(AUTHOR_CRT), None)]);
        assert!(failed.is_empty());
        assert_eq!(contents(&dir), pairs(&[(AUTHOR_P12, b"old author")]));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn prepare_creates_and_rejects_files() {
        let dir = temp_dir("prepare");
        let nested = dir.join("a").join("b");
        assert_eq!(prepare_folder(&nested).unwrap(), nested);
        assert!(nested.is_dir());
        assert!(contents(&nested).is_empty(), "the write probe is removed");
        fs::write(dir.join("file"), b"x").unwrap();
        assert_eq!(prepare_folder(&dir.join("file")).unwrap_err().code(), "folder.not_dir");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn inspect_a_folder() {
        let dir = temp_dir("inspect");
        let info = inspect(&dir);
        assert!(
            info.exists && !info.author_p12 && !info.distributor_p12 && !info.tvs_unknown && !info.duids_need_password
        );
        fs::write(dir.join(AUTHOR_P12), b"x").unwrap();
        assert!(inspect(&dir).tvs_unknown);
        fs::write(dir.join(DISTRIBUTOR_P12), b"x").unwrap();
        let info = inspect(&dir);
        assert!(!info.tvs_unknown && info.duids_need_password);
        fs::write(dir.join(DISTRIBUTOR_CRT), b"garbage").unwrap();
        let info = inspect(&dir);
        assert!(info.distributor_crt_unreadable && info.duids_need_password && info.distributor.is_none());
        assert!(!inspect(&dir.join("missing")).exists);
        fs::remove_dir_all(dir).unwrap();
    }
}
