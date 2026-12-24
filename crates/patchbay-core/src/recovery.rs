//! Previous snapshots and non-destructive state recovery.
use anyhow::Result;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Choice {
    Restore,
    SetAside,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Damage {
    pub file: String,
    pub reason: String,
    /// When the previous copy was saved; `None` unless it can be restored.
    pub previous_ms: Option<u64>,
}

impl Damage {
    /// `T` is what the file holds, so a previous copy that is damaged too is not offered.
    pub(crate) fn new<T: DeserializeOwned>(path: &Path, reason: String) -> Self {
        let copy = previous(path);
        let previous_ms = fs::read(&copy)
            .ok()
            .filter(|bytes| serde_json::from_slice::<T>(bytes).is_ok())
            .and_then(|_| modified_ms(&copy));
        Self {
            file: path.display().to_string(),
            reason,
            previous_ms,
        }
    }
}

fn modified_ms(path: &Path) -> Option<u64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    u64::try_from(modified.duration_since(UNIX_EPOCH).ok()?.as_millis()).ok()
}

pub(crate) fn previous(path: &Path) -> PathBuf {
    path.with_extension("previous.json")
}

fn link_or_copy(path: &Path, to: &Path) -> Result<()> {
    if fs::hard_link(path, to).is_err() {
        let mut input = fs::File::open(path)?;
        let mut output = fs::File::create_new(to)?;
        std::io::copy(&mut input, &mut output)?;
    }
    Ok(())
}

pub(crate) fn keep_previous(path: &Path) -> Result<()> {
    if !path.try_exists()? {
        return Ok(());
    }
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = link_or_copy(path, &temp).and_then(|()| Ok(fs::rename(&temp, previous(path))?));
    // A rename between links to the same inode can leave both names.
    let _ = fs::remove_file(temp);
    result
}

pub(crate) fn damaged_path(path: &Path) -> Result<PathBuf> {
    unused_damaged(path, crate::pty::now_ms())
}

/// Like [`damaged_path`], but the same on every call until the file is moved there, so a move
/// that keeps failing doesn't change what was already reported.
pub(crate) fn stable_damaged_path(path: &Path) -> Result<PathBuf> {
    unused_damaged(path, modified_ms(path).unwrap_or_default())
}

fn unused_damaged(path: &Path, mut stamp: u64) -> Result<PathBuf> {
    loop {
        let name = path.with_extension(format!("damaged-{stamp}.json"));
        if !name.is_symlink() && !name.try_exists()? {
            return Ok(name);
        }
        stamp += 1;
    }
}

pub(crate) fn set_aside(path: &Path) -> Result<()> {
    Ok(fs::rename(path, damaged_path(path)?)?)
}

pub(crate) fn replace_damaged(path: &Path, bytes: &[u8]) -> Result<()> {
    link_or_copy(path, &damaged_path(path)?)?;
    crate::workspace::atomic_write(path, bytes)
}
