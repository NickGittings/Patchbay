use crate::{CmdResult, blocking, err};
use patchbay_core::workspace;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::sync::{Mutex, PoisonError};

const LOG: &str = "interface-errors.log";
const OLD: &str = "interface-errors.log.1";
const ENTRY_LIMIT: usize = 16 * 1024;
const FILE_LIMIT: u64 = 256 * 1024;

#[tauri::command]
pub(crate) async fn interface_error_log(entry: String) -> CmdResult<()> {
    blocking(move || append(&workspace::home().map_err(err)?, &entry).map_err(err)).await
}

fn append(dir: &Path, entry: &str) -> io::Result<()> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(PoisonError::into_inner);
    fs::create_dir_all(dir)?;
    let path = dir.join(LOG);
    let entry = &entry[..entry.floor_char_boundary(ENTRY_LIMIT - 1)];
    if let Ok(info) = fs::metadata(&path)
        && info.len().saturating_add(entry.len() as u64 + 1) > FILE_LIMIT
    {
        fs::rename(&path, dir.join(OLD))?;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    writeln!(options.open(path)?, "{entry}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_and_replaces_the_previous_rotation() {
        let dir = std::env::temp_dir().join(format!("patchbay-errors-{}", std::process::id()));
        append(&dir, "one").unwrap();
        append(&dir, "two").unwrap();
        let path = dir.join(LOG);
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\ntwo\n");
        for marker in ["first", "second"] {
            fs::write(&path, marker).unwrap();
            fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len(FILE_LIMIT - 2)
                .unwrap();
            append(&dir, "x").unwrap();
            assert_eq!(path.metadata().unwrap().len(), FILE_LIMIT);
            append(&dir, "next").unwrap();
            assert!(
                fs::read_to_string(dir.join(OLD))
                    .unwrap()
                    .starts_with(marker)
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), "next\n");
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn truncates_at_a_utf8_boundary() {
        let dir = std::env::temp_dir().join(format!("patchbay-utf8-{}", std::process::id()));
        append(&dir, &"é".repeat(ENTRY_LIMIT)).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join(LOG)).unwrap().len(),
            ENTRY_LIMIT - 1
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
