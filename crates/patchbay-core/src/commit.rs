//! Whole-file commits from the Git panel.
use crate::git::{self, ChangeKind, ChangedFile, RepoGroup};
use crate::remote::{HOOK_TIMEOUT, bounded};
use anyhow::{Result, bail, ensure};
use std::collections::{HashMap, HashSet};
use std::path::Path;

fn with_paths(repo: &Path, args: &[&str], paths: &[&str]) -> Result<()> {
    // --literal-pathspecs would also affect hooks that use globs.
    let mut cmd = git::command(repo);
    cmd.args(["-c", "core.fsmonitor=false"])
        .args(args)
        .args(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(b":(literal)");
        input.extend_from_slice(path.as_bytes());
        input.push(0);
    }
    let (ok, out, err) = bounded(cmd, Some(input), HOOK_TIMEOUT)?;
    if !ok {
        bail!("{}", if err.trim().is_empty() { out } else { err });
    }
    Ok(())
}

/// Whether `old` resolves to `new` on a case-insensitive filesystem, so a
/// case-only rename does not look like a separate file left at `old`.
fn same_case_alias(root: &Path, old: &str, new: &str) -> bool {
    if old.to_lowercase() != new.to_lowercase() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let (Ok(left), Ok(right)) = (
            root.join(old).symlink_metadata(),
            root.join(new).symlink_metadata(),
        ) else {
            return false;
        };
        left.dev() == right.dev() && left.ino() == right.ino()
    }
    #[cfg(not(unix))]
    {
        let _ = root;
        true
    }
}

/// Commit only the selected working-tree files, preserving other staged changes.
///
/// # Errors
/// Rejects stale or ambiguous paths and reports Git and hook failures.
pub fn commit(group: &RepoGroup, files: &[ChangedFile], message: &str) -> Result<()> {
    ensure!(!message.trim().is_empty(), "Enter a commit message");
    ensure!(!files.is_empty(), "Choose files to commit");
    let changes = git::uncommitted(group)?;
    let by_path: HashMap<_, _> = changes
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    // Literal Git pathspecs still recurse into directories. Check both sides
    // of every rename and reject ambiguous paths before touching the index.
    let mut listed = HashSet::new();
    let mut overlaps = HashSet::new();
    for file in &changes {
        for path in std::iter::once(&file.path).chain(&file.old_path) {
            let path = Path::new(path);
            if !listed.insert(path) {
                overlaps.insert(path);
            }
        }
    }
    for path in &listed {
        for parent in path.ancestors().skip(1) {
            if listed.contains(parent) {
                overlaps.insert(parent);
                overlaps.insert(*path);
            }
        }
    }
    let mut paths = Vec::new();
    let mut new = Vec::new();
    for requested in files {
        let Some(file) = by_path.get(requested.path.as_str()).filter(|f| {
            f.path == requested.path && f.old_path == requested.old_path && f.kind == requested.kind
        }) else {
            bail!("{} changed. Check the list and try again.", requested.path);
        };
        let name = &file.path;
        ensure!(
            file.kind != ChangeKind::Conflicted,
            "{name} has unresolved conflicts"
        );
        if file.kind == ChangeKind::Deleted && group.root.join(name).symlink_metadata().is_ok() {
            bail!("{name} still exists on disk. Commit this deletion from a terminal.");
        }
        for path in std::iter::once(name).chain(&file.old_path) {
            ensure!(
                !path.contains(char::REPLACEMENT_CHARACTER),
                "{path} cannot be represented safely"
            );
            ensure!(
                !overlaps.contains(Path::new(path)),
                "{path} overlaps another change. Commit from a terminal."
            );
            paths.push(path.as_str());
        }
        // Check after `overlaps` so recreated untracked/tracked sources keep
        // the overlap error, while ignored files at `old_path` are still refused.
        if let Some(old) = &file.old_path
            && group.root.join(old).symlink_metadata().is_ok()
            && !same_case_alias(&group.root, old, name)
        {
            bail!("{old} still exists on disk. Commit this rename from a terminal.");
        }
        if file.kind == ChangeKind::Untracked {
            new.push(name.as_str());
        }
    }
    let repo = &group.root;
    let result = if new.is_empty() {
        Ok(())
    } else {
        with_paths(repo, &["add", "-N"], &new)
    }
    .and_then(|()| with_paths(repo, &["commit", "--only", "-m", message], &paths));
    if let Err(error) = &result
        && !new.is_empty()
        && let Err(cleanup) = with_paths(repo, &["reset", "-q"], &new)
    {
        bail!("{error}\nCould not undo intent to add: {cleanup}");
    }
    result
}
