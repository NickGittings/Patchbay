//! A project's saved Chat conversations, beside its orchestration state in the repository's
//! Patchbay store. The desktop owns the document's schema; core stores it whole, bounded.
use anyhow::Result;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The largest document stored. The desktop bounds each chat well below this.
pub const LIMIT: usize = 8 * 1024 * 1024;
/// Serializes writes from every window of this process.
static LOCK: Mutex<()> = Mutex::new(());

fn file(root: &Path, project_id: &str) -> Result<PathBuf> {
    let name = crate::workspace::session_id(project_id, "@chats", "");
    Ok(crate::tasks::store_dir(root)?
        .join("chats")
        .join(format!("{name}.json")))
}

/// The project's saved chats, or `None` before any were saved.
///
/// # Errors
/// Fails when the store can't be located, the file can't be read or isn't JSON.
pub fn read(root: &Path, project_id: &str) -> Result<Option<serde_json::Value>> {
    let path = file(root, project_id)?;
    let _lock = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match std::fs::read(&path) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Replace the project's saved chats, owner-only and atomically.
///
/// # Errors
/// Fails over [`LIMIT`], when the document isn't an object, or when the write fails.
pub fn write(root: &Path, project_id: &str, document: &serde_json::Value) -> Result<()> {
    anyhow::ensure!(document.is_object(), "Chat history must be an object");
    let bytes = serde_json::to_vec(document)?;
    anyhow::ensure!(
        bytes.len() <= LIMIT,
        "Chat history is too large to save ({} bytes)",
        bytes.len()
    );
    let path = file(root, project_id)?;
    let _lock = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    crate::workspace::atomic_write(&path, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> PathBuf {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let status = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&dir)
            .status()
            .unwrap();
        assert!(status.success());
        dir
    }

    #[test]
    fn chats_round_trip_per_project_in_a_private_store() {
        let dir = repo();
        assert!(read(&dir, "p").unwrap().is_none());
        let document = serde_json::json!({"version": 1, "chats": [{"id": "a"}]});
        write(&dir, "p", &document).unwrap();
        assert_eq!(read(&dir, "p").unwrap(), Some(document));
        assert!(read(&dir, "other").unwrap().is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = file(&dir, "p").unwrap();
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&path), 0o600);
            assert_eq!(mode(path.parent().unwrap()), 0o700);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn oversized_or_malformed_documents_are_refused_and_keep_the_saved_chats() {
        let dir = repo();
        let document = serde_json::json!({"version": 1, "chats": []});
        write(&dir, "p", &document).unwrap();
        assert!(write(&dir, "p", &serde_json::json!([])).is_err());
        let large = serde_json::json!({"text": "x".repeat(LIMIT)});
        assert!(write(&dir, "p", &large).is_err());
        assert_eq!(read(&dir, "p").unwrap(), Some(document));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
