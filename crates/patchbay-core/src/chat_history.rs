//! A project's saved Chat conversations, beside its orchestration state in the repository's
//! Patchbay store. The desktop owns the document's schema; core stores it whole, bounded.
use anyhow::Result;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The largest document stored. The desktop bounds each chat well below this.
pub const LIMIT: usize = 8 * 1024 * 1024;
/// Serializes writes from every window of this process.
static LOCK: Mutex<()> = Mutex::new(());

/// A project's saved chats and the opaque revision of the bytes read (empty when absent).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub document: Option<serde_json::Value>,
    pub revision: String,
}

fn dir(root: &Path) -> Result<PathBuf> {
    Ok(crate::tasks::store_dir(root)?.join("chats"))
}

fn file(root: &Path, project_id: &str) -> Result<PathBuf> {
    let name = crate::workspace::session_id(project_id, "@chats", "");
    Ok(dir(root)?.join(format!("{name}.json")))
}

fn revision(bytes: &[u8]) -> String {
    use sha2::Digest;
    use std::fmt::Write as _;
    sha2::Sha256::digest(bytes)
        .iter()
        .fold(String::with_capacity(64), |mut out, b| {
            let _ = write!(&mut out, "{b:02x}");
            out
        })
}

/// The project's saved chats, or `None` before any were saved, along with their revision.
///
/// # Errors
/// Fails when the store can't be located, the file can't be read or isn't JSON.
pub fn read(root: &Path, project_id: &str) -> Result<Saved> {
    let path = file(root, project_id)?;
    let _lock = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match std::fs::read(&path) {
        Ok(bytes) => Ok(Saved {
            document: Some(serde_json::from_slice(&bytes)?),
            revision: revision(&bytes),
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Saved {
            document: None,
            revision: String::new(),
        }),
        Err(e) => Err(e.into()),
    }
}

/// Replace the project's saved chats, owner-only and atomically, only when the stored bytes
/// still match `expected_revision`. Returns `Ok(false)` without writing on a mismatch.
///
/// # Errors
/// Fails over [`LIMIT`], when the document isn't an object, or when locking or writing fails.
pub fn write(
    root: &Path,
    project_id: &str,
    document: &serde_json::Value,
    expected_revision: &str,
) -> Result<bool> {
    anyhow::ensure!(document.is_object(), "Chat history must be an object");
    let bytes = serde_json::to_vec(document)?;
    anyhow::ensure!(
        bytes.len() <= LIMIT,
        "Chat history is too large to save ({} bytes)",
        bytes.len()
    );
    let path = file(root, project_id)?;
    let _guard = crate::workspace::store_lock(&LOCK, &dir(root)?.join("chats.lock"))?;
    let current = match std::fs::read(&path) {
        Ok(existing) => revision(&existing),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    if current != expected_revision {
        return Ok(false);
    }
    crate::workspace::atomic_write(&path, &bytes)?;
    Ok(true)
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
        let initial = read(&dir, "p").unwrap();
        assert!(initial.document.is_none());
        assert!(initial.revision.is_empty());
        let document = serde_json::json!({"version": 1, "chats": [{"id": "a"}]});
        assert!(write(&dir, "p", &document, &initial.revision).unwrap());
        let saved = read(&dir, "p").unwrap();
        assert_eq!(saved.document, Some(document.clone()));
        assert!(!saved.revision.is_empty());
        // Stale revision refuses the write and preserves the stored document.
        let stale = serde_json::json!({"version": 1, "chats": []});
        assert!(!write(&dir, "p", &stale, &initial.revision).unwrap());
        assert_eq!(read(&dir, "p").unwrap().document, Some(document));
        assert!(read(&dir, "other").unwrap().document.is_none());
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
        assert!(write(&dir, "p", &document, "").unwrap());
        let rev = read(&dir, "p").unwrap().revision;
        assert!(write(&dir, "p", &serde_json::json!([]), &rev).is_err());
        let large = serde_json::json!({"text": "x".repeat(LIMIT)});
        assert!(write(&dir, "p", &large, &rev).is_err());
        assert_eq!(read(&dir, "p").unwrap().document, Some(document));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_writers_do_not_lose_chat_history_updates() {
        crate::workspace::run_concurrent_writers(
            "chat_history::tests::concurrent_writers_do_not_lose_chat_history_updates",
            4,
            repo,
            |root, writer| {
                for i in 0..25 {
                    let id = format!("w{writer}-c{i}");
                    loop {
                        let saved = read(root, "p").unwrap();
                        let mut doc = saved
                            .document
                            .unwrap_or_else(|| serde_json::json!({"version": 1, "chats": []}));
                        doc["chats"]
                            .as_array_mut()
                            .unwrap()
                            .push(serde_json::json!({"id": id}));
                        if write(root, "p", &doc, &saved.revision).unwrap() {
                            break;
                        }
                    }
                }
            },
            |root| {
                let doc = read(root, "p").unwrap().document.unwrap();
                let chats = doc["chats"].as_array().unwrap();
                assert_eq!(chats.len(), 100);
                for writer in 0..4 {
                    for i in 0..25 {
                        let id = format!("w{writer}-c{i}");
                        assert!(
                            chats.iter().any(|c| c["id"].as_str() == Some(id.as_str())),
                            "missing chat {id}"
                        );
                    }
                }
                let _ = std::fs::remove_dir_all(root);
            },
        );
    }
}
