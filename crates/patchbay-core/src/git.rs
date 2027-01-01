//! Git status per component. A project may span several repos (a parent folder
//! of repos, or repos added from elsewhere), so components are grouped by the
//! repo that contains them and each repo is queried once.

use crate::model::{PROJECT_SCOPE, Project, launch_dir, normalize, relative_path};
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::SystemTime;

/// The nearest folder at or above `dir` containing `.git` (a directory, or a
/// file for worktrees and submodules). Returns a canonical path.
#[must_use]
pub fn repo_root(dir: &Path) -> Option<PathBuf> {
    nearest_repo(&dir.canonicalize().ok()?)
}

/// [`repo_root`] for a folder that is already canonical.
pub(crate) fn nearest_repo(dir: &Path) -> Option<PathBuf> {
    dir.ancestors()
        .find(|d| d.join(".git").exists())
        .map(Path::to_path_buf)
}

/// Components that live in one repo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoGroup {
    pub root: PathBuf,
    /// `(component id, folder prefix within the repo)`; the prefix is empty for
    /// the repo root and otherwise ends in `/`.
    pub members: Vec<(String, String)>,
}

impl RepoGroup {
    /// Pathspecs limiting a query to the members' folders, so a component (or
    /// the project scope) deep inside a large repo doesn't scan all of it.
    /// Empty, meaning the whole repo, when a member sits at the repo root.
    fn pathspecs(&self) -> Vec<String> {
        if self.members.iter().any(|(_, prefix)| prefix.is_empty()) {
            return Vec::new();
        }
        self.members
            .iter()
            .map(|(_, prefix)| prefix.trim_end_matches('/').to_string())
            .collect()
    }
}

/// Group components, given as `(id, canonical folder)`, by containing repo.
/// Components whose folder is not in a repo are left out.
#[must_use]
pub fn group_by_repo(components: &[(String, PathBuf)]) -> Vec<RepoGroup> {
    let mut groups: BTreeMap<PathBuf, Vec<(String, String)>> = BTreeMap::new();
    for (id, dir) in components {
        let Some(root) = nearest_repo(dir) else {
            continue;
        };
        let rel = relative_path(&root, dir);
        let prefix = if rel == "." {
            String::new()
        } else {
            format!("{rel}/")
        };
        groups.entry(root).or_default().push((id.clone(), prefix));
    }
    groups
        .into_iter()
        .map(|(root, members)| RepoGroup { root, members })
        .collect()
}

/// The component owning `path` (relative to the repo root): the member with the
/// longest matching folder prefix, so nested components take their own files.
#[must_use]
pub fn owner_of<'a>(path: &str, members: &'a [(String, String)]) -> Option<&'a str> {
    members
        .iter()
        .filter(|(_, prefix)| path.starts_with(prefix.as_str()))
        .max_by_key(|(_, prefix)| prefix.len())
        .map(|(id, _)| id.as_str())
}

/// Uncommitted-change counts plus which repo each component belongs to.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    /// Changed files per component. Components not in a repo are absent.
    pub changes: HashMap<String, usize>,
    /// Repo folder name per component, only for components whose repo is not
    /// the project root's, so the canvas can label them.
    pub repos: HashMap<String, String>,
}

/// How a file differs from `HEAD`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    TypeChanged,
    Conflicted,
    Untracked,
}

/// One uncommitted change, as listed for review.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    /// Relative to the project root (`../billing/…` for a sibling repo), like
    /// every other path the webview sees.
    pub path: String,
    pub kind: ChangeKind,
    /// The path before a rename, relative to the project root.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    /// Last modification, in Unix milliseconds; absent for deleted files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<u64>,
    /// Lines added and removed against `HEAD`; absent for binary files and
    /// untracked files too large to count.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed: Option<u32>,
}

/// Read-only repository history, independent of component filters.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCommit {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub timestamp: i64,
    pub message: String,
    pub refs: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub commits: Vec<HistoryCommit>,
    pub head: String,
    pub more: bool,
}

/// Snapshot of a worktree's `HEAD` and working-tree status entries for detecting edits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeFingerprint {
    #[serde(default)]
    pub signals: std::collections::BTreeMap<String, String>,
    pub head: Option<String>,
    pub entries: Vec<String>,
}

/// Capture `HEAD` and `git status --porcelain=v1 -uall` entries for `root`, or `Ok(None)` when
/// `root` is not inside a Git repository.
///
/// # Errors
/// Fails if `git` cannot run or `git status` exits unsuccessfully inside a repository.
pub fn worktree_fingerprint(root: &Path) -> Result<Option<WorktreeFingerprint>> {
    let Some(repo) = repo_root(root) else {
        return Ok(None);
    };
    let head_out = git(root)
        .args(["rev-parse", "--verify", "HEAD"])
        .output()
        .context("failed to read Git HEAD")?;
    let head = if head_out.status.success() {
        let rev = String::from_utf8_lossy(&head_out.stdout).trim().to_owned();
        (!rev.is_empty()).then_some(rev)
    } else {
        None
    };
    let status_out = git(root)
        .args(["status", "--porcelain=v1", "-uall", "-z", "--no-renames"])
        .output()
        .context("failed to run git status")?;
    anyhow::ensure!(
        status_out.status.success(),
        "git status failed: {}",
        String::from_utf8_lossy(&status_out.stderr).trim()
    );
    let entries: Vec<_> = String::from_utf8_lossy(&status_out.stdout)
        .split('\0')
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect();
    let signals = entries
        .iter()
        .filter_map(|entry| {
            let path = entry.get(3..)?;
            let file = repo.join(path);
            if !file.starts_with(root) {
                return None;
            }
            let meta = std::fs::symlink_metadata(file).ok()?;
            Some((
                path.to_owned(),
                format!("{}:{:?}", meta.len(), meta.modified().ok()?),
            ))
        })
        .collect();
    Ok(Some(WorktreeFingerprint {
        head,
        entries,
        signals,
    }))
}

/// Repositories and readable folder prefixes from the project/component snapshot.
/// Discovering a containing repo does not grant access to its other folders.
pub fn history_repos(root: &Path, components: &[(String, PathBuf)]) -> Vec<RepoGroup> {
    let mut repos = group_by_repo(&with_project_scope(root, components));
    if let Some(repo) = repo_root(root)
        && let Some(index) = repos.iter().position(|g| g.root == repo)
    {
        let project = repos.remove(index);
        repos.insert(0, project);
    }
    repos
}

pub fn history(repo: &Path, limit: usize) -> Result<HistoryPage> {
    let head = run(git(repo).args(["rev-parse", "--verify", "HEAD"]))
        .unwrap_or_default()
        .trim()
        .to_string();
    let count = limit.clamp(1, 5000);
    let out = run(git(repo)
        .args([
            "log",
            "--no-show-signature",
            "--all",
            "--topo-order",
            "--date-order",
            "--format=%H%x00%P%x00%an%x00%ct%x00%B%x00%D%x00",
            &format!("-{}", count + 1),
        ])
        .args(if head.is_empty() {
            vec![]
        } else {
            vec!["HEAD"]
        }))?;
    let fields: Vec<_> = out.split('\0').collect();
    let mut commits = Vec::new();
    for f in fields.chunks(6) {
        if f.len() < 6 || f[0].trim().is_empty() {
            continue;
        }
        commits.push(HistoryCommit {
            hash: f[0].trim().into(),
            parents: f[1].split_whitespace().map(String::from).collect(),
            author: f[2].into(),
            timestamp: f[3].parse().unwrap_or(0),
            message: f[4].trim_end().into(),
            refs: f[5].into(),
        });
    }
    let more = commits.len() > count;
    commits.truncate(count);
    Ok(HistoryPage {
        commits,
        head,
        more,
    })
}

fn history_base(repo: &Path, hash: &str) -> Result<String> {
    if !matches!(hash.len(), 40 | 64) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("Expected a full commit object ID");
    }
    run(git(repo).args(["cat-file", "-e", &format!("{hash}^{{commit}}")]))?;
    let parents = run(git(repo).args(["rev-list", "--parents", "-n", "1", hash]))?;
    if let Some(parent) = parents.split_whitespace().nth(1) {
        return Ok(parent.into());
    }
    Ok(run(git(repo)
        .args(["hash-object", "-t", "tree", "--stdin"])
        .stdin(Stdio::null()))?
    .trim()
    .into())
}

pub fn history_files(group: &RepoGroup, hash: &str) -> Result<Vec<ChangedFile>> {
    let repo = &group.root;
    let base = history_base(repo, hash)?;
    let names = run(git(repo).args([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "-M",
        "--name-status",
        "-z",
        &base,
        hash,
        "--",
    ]))?;
    let stats = run(git(repo).args([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "-M",
        "--numstat",
        "-z",
        &base,
        hash,
        "--",
    ]))?;
    let counts = parse_numstat(&stats);
    Ok(committed_changes(&names)
        .into_iter()
        // Both sides of a rename must be readable: its patch can expose the
        // old path and content even when the destination is in a granted folder.
        .filter(|(_, old, path)| {
            owner_of(path, &group.members).is_some()
                && old.is_none_or(|old| owner_of(old, &group.members).is_some())
        })
        .map(|(kind, old, path)| {
            let count = counts.get(path);
            ChangedFile {
                path: path.into(),
                kind,
                old_path: old.map(String::from),
                modified_ms: None,
                added: count.map(|c| c.0),
                removed: count.map(|c| c.1),
            }
        })
        .collect())
}

pub fn history_diff(group: &RepoGroup, hash: &str, path: &str) -> Result<FileDiff> {
    let repo = &group.root;
    let base = history_base(repo, hash)?;
    let file = history_files(group, hash)?
        .into_iter()
        .find(|f| f.path == path)
        .ok_or_else(|| anyhow!("File is not part of this commit or is not readable"))?;
    let mut args: Vec<String> = [
        "-c",
        "core.quotePath=true",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-relative",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--submodule=short",
        "-M",
    ]
    .map(String::from)
    .into();
    let old = file.old_path.as_deref().unwrap_or(&file.path);
    let header = format!(
        "diff --git {} {}\n",
        quote_diff_path(&format!("a/{old}")),
        quote_diff_path(&format!("b/{}", file.path)),
    );
    args.extend([base, hash.into(), "--".into(), file.path]);
    args.extend(file.old_path);
    // Literal pathspecs still recurse when a historical file path is now a
    // directory. Select only the exact pair's section, before applying the cap.
    run_capped_matching(repo, &args, &[0], Some(header.as_bytes()))
}

/// Git's C-style path quoting with core.quotePath=true. Spaces are unquoted.
fn quote_diff_path(path: &str) -> String {
    if !path
        .bytes()
        .any(|b| !(32..127).contains(&b) || matches!(b, b'"' | b'\\'))
    {
        return path.into();
    }
    let mut out = String::from("\"");
    for b in path.bytes() {
        match b {
            b'\x07' => out.push_str("\\a"),
            b'\x08' => out.push_str("\\b"),
            b'\t' => out.push_str("\\t"),
            b'\n' => out.push_str("\\n"),
            b'\x0b' => out.push_str("\\v"),
            b'\x0c' => out.push_str("\\f"),
            b'\r' => out.push_str("\\r"),
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            32..=126 => out.push(char::from(b)),
            _ => out.push_str(&format!("\\{b:03o}")),
        }
    }
    out.push('"');
    out
}

/// A file's diff against `HEAD`.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    /// Unified diff text, cut at [`MAX_DIFF_BYTES`].
    pub patch: String,
    pub binary: bool,
    pub truncated: bool,
}

/// Diffs larger than this are cut, so a generated file can't flood the webview.
pub const MAX_DIFF_BYTES: usize = 1 << 20;

/// A changed path from `git status`, relative to its repo.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Entry {
    path: String,
    kind: ChangeKind,
    old_path: Option<String>,
}

impl Entry {
    /// `counts` are a repo's [`line_counts`]; untracked files are counted here.
    fn into_changed(
        self,
        root: &Path,
        repo: &Path,
        counts: &HashMap<String, (u32, u32)>,
    ) -> ChangedFile {
        let abs = repo.join(&self.path);
        let modified_ms = (self.kind != ChangeKind::Deleted)
            .then(|| modified_ms(&abs))
            .flatten();
        let (added, removed) = if self.kind == ChangeKind::Untracked {
            (cached_line_count(&abs), Some(0))
        } else {
            counts
                .get(&self.path)
                .map_or((None, None), |&(a, r)| (Some(a), Some(r)))
        };
        ChangedFile {
            path: relative_path(root, &abs),
            kind: self.kind,
            old_path: self
                .old_path
                .map(|old| relative_path(root, &repo.join(old))),
            modified_ms,
            added,
            removed: added.and(removed),
        }
    }
}

fn modified_ms(path: &Path) -> Option<u64> {
    let modified = path.symlink_metadata().ok()?.modified().ok()?;
    let since = modified.duration_since(SystemTime::UNIX_EPOCH).ok()?;
    u64::try_from(since.as_millis()).ok()
}

/// Line counts of untracked files by path, with the size and mtime they were
/// counted at, so refreshes don't re-read files that haven't changed.
#[derive(Default)]
struct LineCache {
    /// Path → (size, mtime, lines, the refresh that last used it).
    entries: HashMap<PathBuf, (u64, Option<SystemTime>, Option<u32>, u64)>,
    /// Bumped by every [`changes`] refresh.
    refresh: u64,
    /// Size at which entries the last two refreshes didn't use are dropped.
    prune_at: usize,
}
static LINE_CACHE: LazyLock<Mutex<LineCache>> = LazyLock::new(Mutex::default);
/// The cache is pruned no sooner than at this many entries.
const LINE_CACHE_LIMIT: usize = 20_000;

/// Start a refresh, so entries it uses survive the next prune.
fn next_line_refresh() {
    if let Ok(mut cache) = LINE_CACHE.lock() {
        cache.refresh += 1;
    }
}

/// [`count_lines`], reusing the last count while the file's size and mtime
/// are unchanged. Only entries no recent refresh used are evicted, so a repo
/// with more untracked files than [`LINE_CACHE_LIMIT`] still hits the cache.
fn cached_line_count(path: &Path) -> Option<u32> {
    let meta = path.symlink_metadata().ok()?;
    let stamp = (meta.len(), meta.modified().ok());
    if let Ok(mut cache) = LINE_CACHE.lock() {
        let refresh = cache.refresh;
        if let Some(entry) = cache.entries.get_mut(path)
            && (entry.0, entry.1) == stamp
        {
            entry.3 = refresh;
            return entry.2;
        }
    }
    let lines = count_lines(path);
    if let Ok(mut cache) = LINE_CACHE.lock() {
        let cache = &mut *cache;
        if cache.entries.len() >= cache.prune_at.max(LINE_CACHE_LIMIT) {
            let recent = cache.refresh.saturating_sub(1);
            cache.entries.retain(|_, e| e.3 >= recent);
            // A working set past the limit grows the cache instead of
            // pruning on every insert.
            cache.prune_at = cache.entries.len() * 2;
        }
        let refresh = cache.refresh;
        cache
            .entries
            .insert(path.to_path_buf(), (stamp.0, stamp.1, lines, refresh));
    }
    lines
}

/// Lines in an untracked regular file, or `None` for a binary file, one
/// larger than [`MAX_DIFF_BYTES`], or anything else (a symlink or a FIFO).
fn count_lines(path: &Path) -> Option<u32> {
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_DIFF_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_DIFF_BYTES || bytes.contains(&0) {
        return None;
    }
    let newlines = bytes.iter().filter(|&&b| b == b'\n').count();
    let unterminated = usize::from(bytes.last().is_some_and(|&b| b != b'\n'));
    u32::try_from(newlines + unterminated).ok()
}

/// Shared across refreshes, so overlapping requests cannot multiply Git workers.
struct QueryBudget {
    limit: usize,
    active: Mutex<usize>,
    ready: Condvar,
}
struct QueryLease<'a> {
    budget: &'a QueryBudget,
    count: usize,
}
impl QueryBudget {
    fn acquire(&self, requested: usize) -> QueryLease<'_> {
        let mut active = self.active.lock().unwrap();
        while *active == self.limit {
            active = self.ready.wait(active).unwrap();
        }
        let count = requested.min(self.limit - *active);
        *active += count;
        QueryLease {
            budget: self,
            count,
        }
    }
}
impl Drop for QueryLease<'_> {
    fn drop(&mut self) {
        *self.budget.active.lock().unwrap() -= self.count;
        self.budget.ready.notify_all();
    }
}
static QUERY_BUDGET: LazyLock<QueryBudget> = LazyLock::new(|| QueryBudget {
    limit: std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .clamp(1, 4),
    active: Mutex::new(0),
    ready: Condvar::new(),
});

/// Query repos with bounded parallelism, retaining input order and isolating panics.
fn per_repo<T: Send>(
    groups: &[RepoGroup],
    query: impl Fn(&RepoGroup) -> T + Sync,
) -> Vec<Option<T>> {
    query_with_budget(groups, query, &QUERY_BUDGET)
}

fn query_with_budget<T: Send>(
    groups: &[RepoGroup],
    query: impl Fn(&RepoGroup) -> T + Sync,
    budget: &QueryBudget,
) -> Vec<Option<T>> {
    if groups.is_empty() {
        return Vec::new();
    }
    let lease = budget.acquire(groups.len());
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..lease.count)
            .map(|_| {
                let query = &query;
                let next = &next;
                scope.spawn(move || {
                    let mut results = Vec::new();
                    loop {
                        let index = next.fetch_add(1, Ordering::Relaxed);
                        let Some(group) = groups.get(index) else {
                            break;
                        };
                        let result =
                            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| query(group)))
                                .ok();
                        results.push((index, result));
                    }
                    results
                })
            })
            .collect();
        let mut results: Vec<_> = (0..groups.len()).map(|_| None).collect();
        for handle in handles {
            for (index, result) in handle.join().expect("query worker panicked outside query") {
                results[index] = result;
            }
        }
        results
    })
}

/// Run `git status` for every group. `None` where git failed.
fn query_groups(groups: &[RepoGroup]) -> Vec<Option<Vec<Entry>>> {
    per_repo(groups, |g| changed_entries(&g.root, &g.pathspecs()))
        .into_iter()
        .map(Option::flatten)
        .collect()
}

/// `components` plus a [`PROJECT_SCOPE`] member at `root` that takes the
/// changed files under the root no component contains, unless a component
/// already sits at the root.
fn with_project_scope(root: &Path, components: &[(String, PathBuf)]) -> Vec<(String, PathBuf)> {
    let mut all = components.to_vec();
    if !components.iter().any(|(_, dir)| dir == root) {
        all.push((PROJECT_SCOPE.to_string(), root.to_path_buf()));
    }
    all
}

/// Count uncommitted changes per component, running `git status` once per
/// repo. Each changed file is attributed to the most specific component
/// containing it; files under `root` that no component contains count for
/// [`PROJECT_SCOPE`]. `components` are `(id, canonical folder)`; `root` is the
/// canonical project root.
#[must_use]
pub fn status(root: &Path, components: &[(String, PathBuf)]) -> GitStatus {
    let project_repo = repo_root(root);
    let groups = group_by_repo(&with_project_scope(root, components));
    let mut out = GitStatus::default();
    for (group, entries) in groups.iter().zip(query_groups(&groups)) {
        if project_repo.as_ref() != Some(&group.root) {
            let name = group
                .root
                .file_name()
                .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
            for (id, _) in &group.members {
                out.repos.insert(id.clone(), name.clone());
            }
        }
        let Some(entries) = entries else {
            continue;
        };
        for (id, _) in &group.members {
            out.changes.insert(id.clone(), 0);
        }
        for entry in entries {
            if let Some(id) = owner_of(&entry.path, &group.members) {
                *out.changes.entry(id.to_string()).or_default() += 1;
            }
        }
    }
    out
}

/// The changed files per component, attributed like [`status`] counts them,
/// so the lists match the counts (including [`PROJECT_SCOPE`]). Components in
/// a repo get a (possibly empty) list sorted by path; the rest are absent.
#[must_use]
pub fn changes(root: &Path, components: &[(String, PathBuf)]) -> HashMap<String, Vec<ChangedFile>> {
    changes_in(
        root,
        &group_by_repo(&with_project_scope(root, components)),
        None,
    )
}

/// One component's [`changes`]. Only the repo containing it is queried, but
/// with every component of that repo, so files are attributed the same way.
#[must_use]
pub fn component_changes(
    root: &Path,
    components: &[(String, PathBuf)],
    component_id: &str,
) -> Vec<ChangedFile> {
    let groups: Vec<RepoGroup> = group_by_repo(&with_project_scope(root, components))
        .into_iter()
        .filter(|g| g.members.iter().any(|(id, _)| id == component_id))
        .collect();
    changes_in(root, &groups, Some(component_id))
        .remove(component_id)
        .unwrap_or_default()
}

/// The changed files per member of `groups`, or only `only`'s, so other
/// members' untracked files aren't read just to be dropped. Files are built
/// (stat and line count) inside each repo's thread.
fn changes_in(
    root: &Path,
    groups: &[RepoGroup],
    only: Option<&str>,
) -> HashMap<String, Vec<ChangedFile>> {
    next_line_refresh();
    let results = per_repo(groups, |g| {
        let pathspecs = g.pathspecs();
        let entries = changed_entries(&g.root, &pathspecs)?;
        let counts = line_counts(&g.root, &pathspecs);
        let mut out: HashMap<String, Vec<ChangedFile>> = g
            .members
            .iter()
            .filter(|(id, _)| only.is_none_or(|only| id == only))
            .map(|(id, _)| (id.clone(), Vec::new()))
            .collect();
        for entry in entries {
            let Some(id) = owner_of(&entry.path, &g.members) else {
                continue;
            };
            if let Some(files) = out.get_mut(id) {
                files.push(entry.into_changed(root, &g.root, &counts));
            }
        }
        Some(out)
    });
    let mut out: HashMap<String, Vec<ChangedFile>> = HashMap::new();
    for result in results.into_iter().flatten().flatten() {
        out.extend(result);
    }
    for files in out.values_mut() {
        files.sort_by(|a, b| a.path.cmp(&b.path));
    }
    out
}

/// A component that depends on changed components.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Affected {
    pub id: String,
    /// The changed components it depends on, directly or not.
    pub via: Vec<String>,
}

/// Everything the review view shows: changes per component, and the components
/// that depend on changed ones.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub ahead: bool,
    /// Original working changes, before any comparison against a branch.
    pub uncommitted: HashMap<String, Vec<ChangedFile>>,
    pub changes: HashMap<String, Vec<ChangedFile>>,
    pub affected: Vec<Affected>,
}

fn affected_components(
    project: &Project,
    changes: &HashMap<String, Vec<ChangedFile>>,
) -> Vec<Affected> {
    let mut changed: Vec<String> = changes
        .iter()
        .filter(|(id, files)| !files.is_empty() && id.as_str() != PROJECT_SCOPE)
        .map(|(id, _)| id.clone())
        .collect();
    changed.sort();
    project
        .dependents(&changed)
        .into_iter()
        .map(|(id, via)| Affected { id, via })
        .collect()
}

/// [`changes`] for `components` (`(id, canonical folder)`, only folders the
/// user allowed) in `worktree` (see [`in_worktree`]), plus the components of
/// `project` that depend on a changed one. Those can include components not
/// in `components`, since that only reads the map.
///
/// An optional base also includes committed branch changes.
///
/// # Errors
/// Fails for missing or foreign worktrees, invalid base refs, or Git errors.
pub fn review(
    project: &Project,
    components: Vec<(String, PathBuf)>,
    worktree: Option<&str>,
    base: Option<&str>,
) -> Result<Review> {
    let (root, components) = in_worktree(Path::new(&project.root), components, worktree)?;
    let groups = group_by_repo(&with_project_scope(&root, &components));
    let mut review = Review {
        changes: changes_in(&root, &groups, None),
        ..Review::default()
    };
    review.uncommitted = review
        .changes
        .iter()
        .filter(|(_, files)| !files.is_empty())
        .map(|(id, files)| (id.clone(), files.clone()))
        .collect();
    let Some(base) = base else {
        review.affected = affected_components(project, &review.changes);
        return Ok(review);
    };
    crate::tasks::check_branch(&root, base)?;
    let merge_base = run(git(&root).args(["merge-base", base, "HEAD"]))?;
    let repo = nearest_repo(&root).ok_or_else(|| anyhow!("The project isn't in a git repo"))?;
    let group = groups.iter().find(|g| g.root == repo);
    let pathspecs = group.map(RepoGroup::pathspecs).unwrap_or_default();
    // Include all mapped folders in this repo, even siblings of the project,
    // and commits whose changes were later reverted.
    review.ahead = !run(git(&repo)
        .args([
            "rev-list",
            "--max-count=1",
            "HEAD",
            &format!("^{merge_base}"),
            "--",
        ])
        .args(&pathspecs))?
    .is_empty();
    if let Some(group) = group {
        let entries = comparison_entries(&repo, &pathspecs, &merge_base)?;
        let counts = line_counts_at(&repo, &pathspecs, &merge_base);
        for (id, _) in &group.members {
            review.changes.insert(id.clone(), Vec::new());
        }
        for entry in entries {
            if let Some(id) = owner_of(&entry.path, &group.members) {
                review
                    .changes
                    .entry(id.into())
                    .or_default()
                    .push(entry.into_changed(&root, &repo, &counts));
            }
        }
        for files in review.changes.values_mut() {
            files.sort_by(|a, b| a.path.cmp(&b.path));
        }
    }
    review.affected = affected_components(project, &review.changes);
    Ok(review)
}

/// Inspect one listed change, or discard it if the previously confirmed fingerprint still matches.
/// Paths used for writes always come from fresh Git status, never from the caller.
///
/// # Errors
/// Fails on stale selections, unsafe paths, unavailable worktrees or Git errors.
pub fn discard_change(
    root: &Path,
    components: Vec<(String, PathBuf)>,
    worktree: Option<&str>,
    expected: &ChangedFile,
    confirmed: Option<&str>,
) -> Result<String> {
    use sha2::{Digest, Sha256};
    let (root, components) = in_worktree(root, components, worktree)?;
    let allowed = with_project_scope(&root, &components);
    for group in group_by_repo(&allowed) {
        let repo = &group.root;
        let entries =
            changed_entries(repo, &group.pathspecs()).context("Cannot verify Git status")?;
        let Some(entry) = entries
            .into_iter()
            .find(|e| relative_path(&root, &repo.join(&e.path)) == expected.path)
        else {
            continue;
        };
        let file = repo.join(&entry.path);
        let old = entry.old_path.as_ref().map(|p| repo.join(p));
        let stale = "This change has moved or been edited. Refresh and try again.";
        anyhow::ensure!(
            entry.kind == expected.kind
                && (entry.kind == ChangeKind::Deleted
                    || modified_ms(&file) == expected.modified_ms)
                && !entry.path.contains(char::REPLACEMENT_CHARACTER)
                && !entry
                    .old_path
                    .as_ref()
                    .is_some_and(|p| p.contains(char::REPLACEMENT_CHARACTER))
                && old.as_ref().map(|p| relative_path(&root, p)) == expected.old_path,
            "{stale}"
        );
        let mut digest = Sha256::new();
        digest.update(repo.as_os_str().as_encoded_bytes());
        let head = base_tree(repo)?;
        let tree = if head == "HEAD" {
            run(git(repo).args(["rev-parse", "HEAD"]))?
        } else {
            head
        };
        digest.update(&tree);
        for path in std::iter::once(&file).chain(old.iter()) {
            let mut parent = path.parent().context("Invalid path")?;
            while parent
                .symlink_metadata()
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            {
                parent = parent.parent().context("Missing repository")?;
            }
            anyhow::ensure!(
                parent.canonicalize()? == parent
                    && nearest_repo(parent).as_ref() == Some(repo)
                    && allowed
                        .iter()
                        .any(|(_, dir)| path.starts_with(dir) && path != dir),
                "Path outside the selected folders"
            );
            digest.update(path.as_os_str().as_encoded_bytes());
            match path.symlink_metadata() {
                Ok(meta) => {
                    anyhow::ensure!(path == &file, "The original rename path is occupied");
                    anyhow::ensure!(
                        meta.is_file() || meta.is_symlink(),
                        "Cannot discard a directory or special file"
                    );
                    digest.update([u8::from(meta.is_symlink())]);
                    digest.update(meta.len().to_le_bytes());
                    if meta.is_symlink() {
                        digest.update(path.read_link()?.as_os_str().as_encoded_bytes())
                    } else {
                        std::io::copy(&mut File::open(path)?, &mut digest)?;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    digest.update(b"missing");
                }
                Err(e) => return Err(e.into()),
            }
        }
        let paths = std::iter::once(&entry.path).chain(entry.old_path.iter());
        let index = run(git(repo)
            .args(["--literal-pathspecs", "ls-files", "--stage", "-z", "--"])
            .args(paths.clone()))?;
        // A literal Git pathspec can still match descendants. Never let a file/directory
        // replacement restore an entire tree or remove another staged path.
        let head_files = run(git(repo)
            .args(["--literal-pathspecs", "ls-tree", "-z", &tree, "--"])
            .args(paths.clone()))?;
        for record in index
            .split_terminator('\0')
            .chain(head_files.split_terminator('\0'))
        {
            let (mode, name) = record.split_once('\t').context("Invalid Git file record")?;
            anyhow::ensure!(
                !mode.starts_with("040000")
                    && !mode.starts_with("160000")
                    && paths.clone().any(|p| p == name),
                "Cannot discard a directory or submodule"
            );
        }
        digest.update(index.as_bytes());
        let fingerprint = format!("{:x}", digest.finalize());
        if let Some(previous) = confirmed {
            anyhow::ensure!(previous == fingerprint, "{stale}");
            if entry.kind == ChangeKind::Untracked {
                anyhow::ensure!(index.is_empty(), "{stale}");
                std::fs::remove_file(file)?;
            } else {
                run(git(repo)
                    .args([
                        "--literal-pathspecs",
                        "restore",
                        "--staged",
                        "--worktree",
                        "--source",
                        &tree,
                        "--",
                    ])
                    .args(paths))?;
            }
        }
        return Ok(fingerprint);
    }
    bail!("The selected uncommitted change is no longer available")
}
/// One net tracked comparison, with untracked and unresolved paths from status.
fn comparison_entries(repo: &Path, pathspecs: &[String], base: &str) -> Result<Vec<Entry>> {
    let names = run(git(repo)
        .args([
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--name-status",
            "-M",
            "-z",
            base,
            "--",
        ])
        .args(pathspecs))?;
    let mut entries: Vec<Entry> = committed_changes(&names)
        .into_iter()
        .map(|(kind, old, path)| Entry {
            path: path.into(),
            kind,
            old_path: old.map(String::from),
        })
        .collect();
    let status: Vec<Entry> = changed_entries(repo, pathspecs)
        .context("git status failed")?
        .into_iter()
        .filter(|e| matches!(e.kind, ChangeKind::Untracked | ChangeKind::Conflicted))
        .collect();
    let overrides: HashSet<&str> = status.iter().map(|e| e.path.as_str()).collect();
    // A recreated untracked path must display its current content, even when
    // the comparison reports its committed deletion. Conflicts remain visible
    // until the index is resolved, including when their content matches base.
    entries.retain(|e| !overrides.contains(e.path.as_str()));
    entries.extend(status);
    Ok(entries)
}

/// The files of `git diff --name-status -z`: each one's kind, the path it was
/// renamed from, and its path, from the repo's top folder.
fn committed_changes(out: &str) -> Vec<(ChangeKind, Option<&str>, &str)> {
    let mut fields = out.split('\0').filter(|p| !p.is_empty());
    let mut files = Vec::new();
    while let Some(status) = fields.next() {
        // A rename or a copy names its source first; only a rename keeps it.
        let (kind, source) = match status.as_bytes().first() {
            Some(b'A') => (ChangeKind::Added, false),
            Some(b'C') => (ChangeKind::Added, true),
            Some(b'D') => (ChangeKind::Deleted, false),
            Some(b'R') => (ChangeKind::Renamed, true),
            Some(b'T') => (ChangeKind::TypeChanged, false),
            Some(b'U') => (ChangeKind::Conflicted, false),
            _ => (ChangeKind::Modified, false),
        };
        let old = if source { fields.next() } else { None };
        let Some(path) = fields.next() else { break };
        let old = old.filter(|_| kind == ChangeKind::Renamed);
        files.push((kind, old, path));
    }
    files
}

/// Which changed file to diff: `path` (relative to the project root) as
/// listed by [`changes`] for `component_id`, with the `old_path` it lists for
/// a rename, so the rename is detected.
#[derive(Debug, Clone, Copy)]
pub struct DiffTarget<'a> {
    pub component_id: &'a str,
    pub path: &'a str,
    pub old_path: Option<&'a str>,
}

/// The diff against `HEAD` of a changed file in `worktree` (see
/// [`in_worktree`]). The file must be one of the component's [`changes`]:
/// only listed paths are read, so the webview can't use this to read
/// arbitrary files. Untracked files diff as fully added; in a repo without
/// commits everything diffs against the empty tree. External diff drivers and
/// textconv filters are off, since they would run commands a repo's config
/// names.
///
/// # Errors
/// Fails if `worktree` isn't usable, the component isn't in a repo, the path
/// isn't one of its changes, or git fails.
pub fn diff(
    root: &Path,
    components: Vec<(String, PathBuf)>,
    worktree: Option<&str>,
    target: DiffTarget<'_>,
) -> Result<FileDiff> {
    diff_with_base(root, components, worktree, target, None)
}

/// Diff a listed file against the review merge base, or HEAD when omitted.
///
/// # Errors
/// Fails for invalid bases, inaccessible paths, foreign worktrees, or Git errors.
pub fn diff_with_base(
    root: &Path,
    components: Vec<(String, PathBuf)>,
    worktree: Option<&str>,
    target: DiffTarget<'_>,
    base: Option<&str>,
) -> Result<FileDiff> {
    let (root, components) = in_worktree(root, components, worktree)?;
    let DiffTarget {
        component_id,
        path,
        old_path,
    } = target;
    let group = group_by_repo(&with_project_scope(&root, &components))
        .into_iter()
        .find(|g| g.members.iter().any(|(id, _)| id == component_id))
        .ok_or_else(|| anyhow!("This component isn't in a git repo"))?;
    let comparison = if repo_root(&root).as_ref() == Some(&group.root) {
        base.map(|base| {
            crate::tasks::check_branch(&root, base)?;
            run(git(&group.root).args(["merge-base", base, "HEAD"]))
        })
        .transpose()?
    } else {
        None
    };
    let not_listed = || anyhow!("{path} has no changes in this comparison");
    // Ask git about just this file (and its rename source), not the whole repo.
    let in_repo = |p: &str| {
        let abs = normalize(&root.join(p));
        (abs != group.root && abs.starts_with(&group.root))
            .then(|| relative_path(&group.root, &abs))
    };
    let mut pathspecs = vec![in_repo(path).ok_or_else(not_listed)?];
    pathspecs.extend(old_path.and_then(in_repo));
    let entries = if let Some(base) = &comparison {
        comparison_entries(&group.root, &group.pathspecs(), base)?
    } else {
        changed_entries(&group.root, &pathspecs).context("git status failed")?
    };
    let entry = entries
        .into_iter()
        .filter(|e| owner_of(&e.path, &group.members) == Some(component_id))
        .find(|e| relative_path(&root, &group.root.join(&e.path)) == path)
        .ok_or_else(not_listed)?;
    let repo = &group.root;
    let mut args: Vec<String> = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"]
        .map(String::from)
        .into();
    if entry.kind == ChangeKind::Untracked {
        args.extend(["--no-index", "--", "/dev/null"].map(String::from));
        args.push(entry.path);
    } else {
        args.extend([
            "-M".to_string(),
            comparison.unwrap_or(base_tree(repo)?),
            "--".to_string(),
        ]);
        args.push(entry.path);
        args.extend(entry.old_path);
    }
    // `--no-index` exits 1 when the files differ.
    run_capped(repo, &args, &[0, 1])
}

/// Lines added and removed per changed tracked path (relative to `repo`, the
/// new path for a rename), from one `git diff --numstat` against `HEAD`, like
/// [`diff`] compares, limited to `pathspecs` (none for the whole repo).
/// Binary files are absent; so is everything if git fails.
fn line_counts(repo: &Path, pathspecs: &[String]) -> HashMap<String, (u32, u32)> {
    let Ok(base) = base_tree(repo) else {
        return HashMap::new();
    };
    line_counts_at(repo, pathspecs, &base)
}

fn line_counts_at(repo: &Path, pathspecs: &[String], base: &str) -> HashMap<String, (u32, u32)> {
    let output = git(repo)
        .args([
            "diff",
            "--numstat",
            "-z",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            base,
            "--",
        ])
        .args(pathspecs)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    match output {
        Ok(o) if o.status.success() => parse_numstat(&String::from_utf8_lossy(&o.stdout)),
        _ => HashMap::new(),
    }
}

/// `git diff --numstat -z` output: `added\tremoved\tpath\0`, or for a rename
/// `added\tremoved\t\0old\0new\0`. Binary files (`-\t-`) are skipped.
fn parse_numstat(out: &str) -> HashMap<String, (u32, u32)> {
    let mut counts = HashMap::new();
    let mut records = out.split('\0');
    while let Some(record) = records.next() {
        let mut fields = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let path = if path.is_empty() {
            records.next();
            records.next().unwrap_or_default()
        } else {
            path
        };
        if let (Ok(a), Ok(r)) = (added.parse(), removed.parse()) {
            counts.insert(path.to_string(), (a, r));
        }
    }
    counts
}

/// A worktree of the project root's repo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    /// Absolute and canonical; [`in_worktree`] takes it back.
    pub path: String,
    /// Short branch name; absent for a detached `HEAD`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub head: String,
    /// The repo's main worktree, which git lists first.
    pub main: bool,
    /// The worktree the project is open in.
    pub current: bool,
}

/// The worktrees of the repo containing `root` (canonical), main first. Bare
/// and missing (prunable) worktrees are left out; empty if `root` isn't in a
/// repo or git fails.
#[must_use]
pub fn worktrees(root: &Path) -> Vec<Worktree> {
    try_worktrees(root).unwrap_or_default()
}

/// [`worktrees`], telling a failed listing apart from a repo without any:
/// empty only when `root` isn't in a repo.
///
/// # Errors
/// Fails if `git worktree list` cannot run or exits unsuccessfully.
pub fn try_worktrees(root: &Path) -> Result<Vec<Worktree>> {
    let Some(repo) = nearest_repo(root) else {
        return Ok(Vec::new());
    };
    let output = git(&repo)
        .args(["worktree", "list", "--porcelain"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .context("could not run git worktree list")?;
    if !output.status.success() {
        bail!("git worktree list failed ({})", output.status);
    }
    Ok(parse_worktrees(&String::from_utf8_lossy(&output.stdout))
        .into_iter()
        .enumerate()
        .filter(|(_, w)| !w.bare)
        .filter_map(|(i, w)| {
            let path = printed_path(&w.path).canonicalize().ok()?;
            Some(Worktree {
                current: path == repo,
                path: path.to_string_lossy().into_owned(),
                branch: w.branch,
                head: w.head,
                main: i == 0,
            })
        })
        .collect())
}

#[derive(Debug, Default, PartialEq, Eq)]
struct RawWorktree {
    path: String,
    head: String,
    branch: Option<String>,
    bare: bool,
}

/// Find the deepest registered worktree owning a session's launch directory.
/// A retained session may outlive its component directory, so keep its recorded path
/// when canonicalization is no longer possible.
#[must_use]
pub fn owning_worktree<'a>(trees: &'a [Worktree], cwd: &Path) -> Option<&'a Worktree> {
    let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
    trees
        .iter()
        .filter(|tree| cwd.starts_with(&tree.path))
        .max_by_key(|tree| Path::new(&tree.path).components().count())
}

/// Local branch names of the repo containing `root`, sorted.
///
/// # Errors
/// Fails when `root` isn't in a repository or git fails.
pub fn branches(root: &Path) -> Result<Vec<String>> {
    Ok(
        run(git(root).args(["for-each-ref", "--format=%(refname)", "refs/heads/"]))?
            .lines()
            .filter_map(|r| r.strip_prefix("refs/heads/"))
            .map(str::to_owned)
            .collect(),
    )
}

/// `git worktree list --porcelain`: blank-line separated blocks of
/// `worktree <path>`, `HEAD <sha>`, `branch refs/heads/<name>` or `detached`,
/// and flags such as `bare`, `locked` and `prunable`.
fn parse_worktrees(out: &str) -> Vec<RawWorktree> {
    let mut list = Vec::new();
    let mut current: Option<RawWorktree> = None;
    for line in out.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            list.extend(current.take());
            current = Some(RawWorktree {
                path: path.to_string(),
                ..RawWorktree::default()
            });
            continue;
        }
        let Some(w) = current.as_mut() else {
            continue;
        };
        if let Some(head) = line.strip_prefix("HEAD ") {
            w.head = head.to_string();
        } else if let Some(branch) = line.strip_prefix("branch ") {
            let short = branch.strip_prefix("refs/heads/").unwrap_or(branch);
            w.branch = Some(short.to_string());
        } else if line == "bare" {
            w.bare = true;
        }
    }
    list.extend(current);
    list
}

/// `root` and `components` (canonical) as they are in `worktree`, a path
/// [`worktrees`] returned for the project root's repo, so the webview can only
/// pick the repo's own worktrees. Components outside that repo, or whose
/// folder doesn't exist in the worktree, are left out. `None`, or the current
/// worktree, returns them unchanged. Worktrees share the repo's config, so
/// running git there trusts no more than the open project already does.
///
/// # Errors
/// Fails if `worktree` isn't one of the repo's worktrees, or the project
/// folder doesn't exist in it.
pub fn in_worktree(
    root: &Path,
    components: Vec<(String, PathBuf)>,
    worktree: Option<&str>,
) -> Result<(PathBuf, Vec<(String, PathBuf)>)> {
    let Some(worktree) = worktree else {
        return Ok((root.to_path_buf(), components));
    };
    let repo = nearest_repo(root).ok_or_else(|| anyhow!("The project isn't in a git repo"))?;
    let target = worktrees(root)
        .into_iter()
        .find(|w| w.path == worktree)
        .map(|w| PathBuf::from(w.path))
        .ok_or_else(|| anyhow!("{worktree} isn't a worktree of this repo"))?;
    if target == repo {
        return Ok((root.to_path_buf(), components));
    }
    let mapped = |dir: &Path| -> Option<PathBuf> {
        let rel = dir.strip_prefix(&repo).ok()?;
        let dir = target.join(rel).canonicalize().ok()?;
        (dir.starts_with(&target) && dir.is_dir()).then_some(dir)
    };
    let new_root =
        mapped(root).ok_or_else(|| anyhow!("The project folder isn't in that worktree"))?;
    let components = components
        .into_iter()
        .filter(|(_, dir)| nearest_repo(dir).as_ref() == Some(&repo))
        .filter_map(|(id, dir)| Some((id, mapped(&dir)?)))
        .collect();
    Ok((new_root, components))
}

/// `HEAD`, or the empty tree in a repo without commits.
fn base_tree(repo: &Path) -> Result<String> {
    if git(repo)
        .args(["rev-parse", "--verify", "-q", "HEAD"])
        .stdout(Stdio::null())
        .status()?
        .success()
    {
        return Ok("HEAD".into());
    }
    // Hashing an empty tree works for SHA-1 and SHA-256 repos alike.
    let out = git(repo)
        .args(["hash-object", "-t", "tree", "--stdin"])
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        bail!("git hash-object failed");
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Run git in `repo`, keeping at most [`MAX_DIFF_BYTES`] of its output.
fn run_capped(repo: &Path, args: &[String], ok: &[i32]) -> Result<FileDiff> {
    run_capped_matching(repo, args, ok, None)
}

/// Keep only the diff section starting with `header`, if given. Discard other
/// sections without spending the selected file's output budget.
fn run_capped_matching(
    repo: &Path,
    args: &[String],
    ok: &[i32],
    header: Option<&[u8]>,
) -> Result<FileDiff> {
    let mut child = git(repo)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdout = BufReader::new(
        child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("git diff has no output"))?,
    );
    let mut bytes = Vec::new();
    let mut selected = header.is_none();
    let mut line_start = true;
    let mut stopped = false;
    let mut truncated = false;
    loop {
        let mut line = Vec::new();
        // Bound even a single very long line, including lines being discarded.
        let read = stdout
            .by_ref()
            .take(MAX_DIFF_BYTES as u64 + 1)
            .read_until(b'\n', &mut line)?;
        if read == 0 {
            break;
        }
        if line_start && line.starts_with(b"diff --git ") && header.is_some() {
            if selected && header != Some(line.as_slice()) {
                stopped = true;
                break;
            }
            selected = header == Some(line.as_slice());
        }
        line_start = line.ends_with(b"\n");
        if selected {
            let remaining = MAX_DIFF_BYTES - bytes.len();
            bytes.extend_from_slice(&line[..line.len().min(remaining)]);
            if line.len() > remaining {
                truncated = true;
                stopped = true;
                break;
            }
        }
    }
    if stopped {
        let _ = child.kill();
    }
    let status = child.wait()?;
    if !stopped && !status.code().is_some_and(|c| ok.contains(&c)) {
        bail!("git diff failed ({status})");
    }
    if header.is_some() && !selected {
        bail!("Git did not return a patch for the selected file pair");
    }
    let patch = String::from_utf8_lossy(&bytes).into_owned();
    let binary = patch
        .lines()
        .any(|l| l.starts_with("Binary files ") && l.ends_with(" differ"));
    Ok(FileDiff {
        patch,
        binary,
        truncated,
    })
}

/// `git -C repo`. Every Git command starts here, so Git never sees the verbatim form of a
/// canonical Windows path. Any other path among its arguments needs [`launch_dir`] too.
pub(crate) fn command(repo: &Path) -> Command {
    let mut cmd = crate::process::background_command("git");
    cmd.arg("-C").arg(launch_dir(repo));
    cmd
}

/// An absolute path Git printed. Git writes a Windows verbatim path with forward slashes
/// (`//?/C:/x`), which Rust reads as a share named `C:` on a host named `?`.
/// Canonicalize the result before comparing or storing it.
pub(crate) fn printed_path(path: &str) -> PathBuf {
    if path.starts_with("//?/") {
        launch_dir(Path::new(&path.replace('/', "\\")))
    } else {
        path.into()
    }
}

/// [`command`] with fsmonitor off, so refreshes and review never start a
/// hook or daemon, and without optional locks, so they never rewrite the
/// index (which would wake the watcher again). Pathspecs are literal, so
/// folder and file names like `[id]` match only themselves.
pub(crate) fn git(repo: &Path) -> Command {
    let mut cmd = command(repo);
    cmd.args([
        "-c",
        "core.fsmonitor=false",
        "--no-optional-locks",
        "--literal-pathspecs",
    ]);
    cmd
}

/// `git worktree <options> <path>` in `repo`, with `path` in a form Git can use on Windows
/// ([`launch_dir`]).
pub(crate) fn worktree_command(repo: &Path, options: &[&str], path: &Path) -> Command {
    let mut cmd = git(repo);
    cmd.arg("worktree").args(options).arg(launch_dir(path));
    cmd
}

/// Paths with uncommitted changes, relative to `repo`.
#[cfg(test)]
fn changed_paths(repo: &Path) -> Option<Vec<String>> {
    Some(
        changed_entries(repo, &[])?
            .into_iter()
            .map(|e| e.path)
            .collect(),
    )
}

/// Whole-file changes in granted folders, relative to the repository root.
///
/// # Errors
/// Returns an error if Git cannot read the status.
pub fn uncommitted(group: &RepoGroup) -> Result<Vec<ChangedFile>> {
    let specs = group.pathspecs();
    let entries = changed_entries(&group.root, &specs).context("git status failed")?;
    let counts = line_counts(&group.root, &specs);
    let allowed = |path: &str| owner_of(path, &group.members).is_some();
    let mut files: Vec<_> = entries
        .into_iter()
        .filter(|e| allowed(&e.path) && e.old_path.as_deref().is_none_or(allowed))
        .map(|e| e.into_changed(&group.root, &group.root, &counts))
        .collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// Uncommitted changes, relative to `repo`, limited to `pathspecs` (none for
/// the whole repo). Nested repos and submodules are skipped: they are counted
/// as their own repo. Like `git status` in a terminal this still honours the
/// repo's own config (filters, for one), so callers must pass only folders
/// the user opened or allowed.
fn changed_entries(repo: &Path, pathspecs: &[String]) -> Option<Vec<Entry>> {
    let output = git(repo)
        .args([
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
            "--",
        ])
        .args(pathspecs)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(parse_porcelain_v2(
        &String::from_utf8_lossy(&output.stdout),
        |dir| repo.join(dir).join(".git").exists(),
    ))
}

/// Whether a worktree contains untracked files, which native Codex base-branch
/// review omits. Uses the same status scan as [`review_coverage`].
///
/// # Errors
/// Fails when `git status` fails.
pub(crate) fn has_untracked(repo: &Path) -> Result<bool> {
    let entries = changed_entries(repo, &[]).context("git status failed")?;
    Ok(entries.iter().any(|e| e.kind == ChangeKind::Untracked))
}

/// Whether an uncommitted or untracked file anywhere in the worktree at `repo`
/// (its top level) changed after `since_ms` (Unix ms). A deleted file counts
/// its nearest remaining folder's mtime.
///
/// # Errors
/// Fails when `git status` fails.
pub fn changed_since(repo: &Path, since_ms: u64) -> Result<bool> {
    review_coverage(repo, since_ms).map(|c| c.edited)
}

/// What one status scan says about a review's coverage of a worktree.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Coverage {
    /// An uncommitted or untracked file changed after the review started.
    pub edited: bool,
    /// The worktree holds untracked files.
    pub untracked: bool,
}

/// [`changed_since`], also reporting whether any file is untracked.
pub(crate) fn review_coverage(repo: &Path, since_ms: u64) -> Result<Coverage> {
    let entries = changed_entries(repo, &[]).context("git status failed")?;
    let edited = entries.iter().any(|entry| {
        let mut path = repo.join(&entry.path);
        loop {
            if let Some(ms) = modified_ms(&path) {
                return ms > since_ms;
            }
            if !path.pop() {
                return true;
            }
        }
    });
    let untracked = entries.iter().any(|e| e.kind == ChangeKind::Untracked);
    Ok(Coverage { edited, untracked })
}

/// How a tracked entry's `XY` field compares to `HEAD`.
fn kind_of(xy: &str) -> ChangeKind {
    let mut letters = xy.chars();
    let (x, y) = (letters.next(), letters.next());
    match (x, y) {
        (_, Some('D')) | (Some('D'), _) => ChangeKind::Deleted,
        // `.A` is an intent-to-add file (`git add -N`), also absent from HEAD.
        (Some('A' | 'C'), _) | (_, Some('A')) => ChangeKind::Added,
        (Some('R'), _) => ChangeKind::Renamed,
        (Some('T'), _) | (_, Some('T')) => ChangeKind::TypeChanged,
        _ => ChangeKind::Modified,
    }
}

/// Changes from `git status --porcelain=v2 -z` output. Submodules are
/// dropped, as are untracked folders (`dir/`, how git lists a nested repo) for
/// which `is_repo` holds; only those few entries cost a filesystem check.
/// A path is listed once: after `git rm --cached` git reports it both as a
/// staged deletion and as untracked, and the deletion (listed first) is what
/// a diff against `HEAD` shows.
fn parse_porcelain_v2(out: &str, is_repo: impl Fn(&str) -> bool) -> Vec<Entry> {
    let mut entries: Vec<Entry> = Vec::new();
    let mut seen = HashSet::new();
    let mut records = out.split('\0');
    while let Some(record) = records.next() {
        // Tracked entries: "<kind> <XY> <sub> ..." with the path as the last field.
        let (fields, original) = match record.as_bytes().first() {
            // A rename or copy is followed by its original path.
            Some(b'1') => (9, None),
            Some(b'2') => (10, records.next()),
            Some(b'u') => (11, None),
            Some(b'?') => {
                let path = &record[2..];
                match path.strip_suffix('/') {
                    Some(dir) if is_repo(dir) => {}
                    _ if !seen.insert(path) => {}
                    _ => entries.push(Entry {
                        path: path.to_string(),
                        kind: ChangeKind::Untracked,
                        old_path: None,
                    }),
                }
                continue;
            }
            _ => continue,
        };
        let parts: Vec<&str> = record.splitn(fields, ' ').collect();
        if parts.len() != fields || parts[2].starts_with('S') {
            continue;
        }
        // Staged, then deleted from the working tree: compared with `HEAD`, an
        // added or copied path never existed, and a renamed one is just the
        // deletion of its original path.
        let (path, original) = match parts[1].as_bytes() {
            [b'A' | b'C', b'D'] if fields != 11 => continue,
            [b'R', b'D'] if fields != 11 => match original {
                Some(old) => (old, None),
                None => continue,
            },
            _ => (parts[fields - 1], original),
        };
        if !seen.insert(path) {
            continue;
        }
        let kind = if fields == 11 {
            ChangeKind::Conflicted
        } else {
            kind_of(parts[1])
        };
        entries.push(Entry {
            path: path.to_string(),
            kind,
            old_path: original
                .filter(|_| kind == ChangeKind::Renamed)
                .map(str::to_string),
        });
    }
    entries
}

/// Run a git command, failing with its own error message.
pub(crate) fn run(cmd: &mut Command) -> Result<String> {
    let out = cmd.stdin(Stdio::null()).output().context("running git")?;
    if !out.status.success() {
        let message = String::from_utf8_lossy(&out.stderr).trim().to_string();
        bail!(if message.is_empty() {
            "git failed".to_string()
        } else {
            message
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The object/ref store shared by all linked worktrees.
pub(crate) fn common_dir(root: &Path) -> Result<PathBuf> {
    Ok(printed_path(&run(git(root).args([
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
    ]))?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::normalize;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::{env, fs, process};

    #[test]
    fn git_receives_canonical_windows_paths_without_the_verbatim_prefix() {
        let args = |cmd: &Command| -> Vec<String> {
            cmd.get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect()
        };
        let repo = Path::new(r"\\?\C:\code\my shop");
        for cmd in [command(repo), git(repo)] {
            assert_eq!(args(&cmd)[..2], ["-C", r"C:\code\my shop"]);
        }
        let add = worktree_command(
            repo,
            &["add", "-b", "fix/login"],
            Path::new(r"\\?\C:\code\my shop-fix-login"),
        );
        let add = args(&add);
        assert_eq!(
            add[add.len() - 5..],
            [
                "worktree",
                "add",
                "-b",
                "fix/login",
                r"C:\code\my shop-fix-login"
            ]
        );
        // Other platforms' paths pass through.
        assert_eq!(
            args(&command(Path::new("/code/shop"))),
            ["-C", "/code/shop"]
        );
    }

    #[test]
    fn verbatim_paths_git_prints_read_as_windows_paths() {
        for (printed, expected) in [
            ("//?/C:/code/shop/.git", r"C:\code\shop\.git"),
            ("//?/UNC/host/share/shop", r"\\host\share\shop"),
            // Needs its prefix, so it keeps the form Windows reads.
            ("//?/C:/code/trailing.", r"\\?\C:\code\trailing."),
            ("C:/code/shop/.git", "C:/code/shop/.git"),
            ("//host/share/shop", "//host/share/shop"),
            ("/code/shop/.git", "/code/shop/.git"),
            (".git/MERGE_HEAD", ".git/MERGE_HEAD"),
        ] {
            assert_eq!(printed_path(printed), PathBuf::from(expected), "{printed}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_git_paths_canonicalize_to_the_repo_they_came_from() {
        let f = Fixture::new();
        assert!(f.repo("shop"), "git is needed");
        let root = f.0.join("shop");
        assert!(root.to_str().unwrap().starts_with(r"\\?\"));
        let common = common_dir(&root).unwrap();
        assert!(!common.to_str().unwrap().contains('?'), "{common:?}");
        assert_eq!(
            common.canonicalize().unwrap(),
            root.join(".git").canonicalize().unwrap()
        );
        let trees = try_worktrees(&root).unwrap();
        assert_eq!(trees.len(), 1);
        assert_eq!(Path::new(&trees[0].path), root);
        assert!(trees[0].main && trees[0].current);
    }

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = env::temp_dir().join(format!(
                "patchbay-git-{}-{}",
                process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir.canonicalize().unwrap())
        }

        fn write(&self, rel: &str, text: &str) {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }

        /// `git init` with one committed file; false if git is unavailable.
        fn repo(&self, rel: &str) -> bool {
            let dir = self.0.join(rel);
            fs::create_dir_all(&dir).unwrap();
            self.write(&format!("{rel}/README"), "hi");
            let git = |args: &[&str]| {
                command(&dir)
                    .args([
                        "-c",
                        "user.name=t",
                        "-c",
                        "user.email=t@t",
                        "-c",
                        "commit.gpgsign=false",
                    ])
                    .args(args)
                    .output()
                    .is_ok_and(|o| o.status.success())
            };
            git(&["init", "-q"]) && git(&["add", "."]) && git(&["commit", "-qm", "init"])
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    #[ignore = "manual release-mode performance measurement"]
    fn many_repo_query_measurement() {
        let groups: Vec<_> = (0..64)
            .map(|i| RepoGroup {
                root: PathBuf::from(i.to_string()),
                members: Vec::new(),
            })
            .collect();
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let start = std::time::Instant::now();
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        per_repo(&groups, |_| {
                            let n = active.fetch_add(1, Ordering::SeqCst) + 1;
                            peak.fetch_max(n, Ordering::SeqCst);
                            std::thread::sleep(std::time::Duration::from_millis(2));
                            active.fetch_sub(1, Ordering::SeqCst);
                        })
                    })
                })
                .collect();
            for handle in handles {
                assert_eq!(handle.join().unwrap().len(), groups.len());
            }
        });
        eprintln!(
            "4 concurrent refreshes of 64 simulated 2ms repo queries: {:?}, peak={}, budget={}",
            start.elapsed(),
            peak.load(Ordering::SeqCst),
            QUERY_BUDGET.limit
        );
    }

    #[test]
    fn queries_share_budget_preserve_order_and_recover_after_panics() {
        let budget = QueryBudget {
            limit: 2,
            active: Mutex::new(0),
            ready: Condvar::new(),
        };
        let groups: Vec<_> = (0..20)
            .map(|i| RepoGroup {
                root: PathBuf::from(i.to_string()),
                members: Vec::new(),
            })
            .collect();
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..3)
                .map(|_| {
                    scope.spawn(|| {
                        query_with_budget(
                            &groups,
                            |g| {
                                let n = active.fetch_add(1, Ordering::SeqCst) + 1;
                                peak.fetch_max(n, Ordering::SeqCst);
                                std::thread::sleep(std::time::Duration::from_millis(1));
                                active.fetch_sub(1, Ordering::SeqCst);
                                let index: usize = g.root.to_str().unwrap().parse().unwrap();
                                assert_ne!(index, 7, "injected query panic");
                                index
                            },
                            &budget,
                        )
                    })
                })
                .collect();
            for handle in handles {
                let results = handle.join().unwrap();
                for (i, result) in results.into_iter().enumerate() {
                    assert_eq!(result, (i != 7).then_some(i));
                }
            }
        });
        assert!(peak.load(Ordering::SeqCst) <= 2);
        assert_eq!(*budget.active.lock().unwrap(), 0);
        assert_eq!(
            query_with_budget(&groups[..1], |_| 42, &budget),
            vec![Some(42)]
        );
        assert!(query_with_budget::<usize>(&[], |_| panic!("empty query"), &budget).is_empty());
    }

    #[test]
    fn history_handles_roots_renames_deletions_and_literal_paths() {
        let f = Fixture::new();
        assert!(f.repo("."));
        let first = history(&f.0, 1).unwrap();
        let hash = &first.commits[0].hash;
        assert!(
            history_diff(&history_repos(&f.0, &[])[0], hash, "README")
                .unwrap()
                .patch
                .contains("+hi")
        );
        assert!(history_diff(&history_repos(&f.0, &[])[0], hash, "../outside").is_err());
        assert!(history_files(&history_repos(&f.0, &[])[0], "HEAD").is_err());
        assert!(history_files(&history_repos(&f.0, &[])[0], &"0".repeat(40)).is_err());
        assert!(run_git(&f.0, &["mv", "README", "[literal]"]));
        assert!(run_git(&f.0, &["commit", "-qm", "rename"]));
        let page = history(&f.0, 1).unwrap();
        assert!(page.more);
        let files = history_files(&history_repos(&f.0, &[])[0], &page.head).unwrap();
        assert_eq!(files[0].kind, ChangeKind::Renamed);
        assert_eq!(files[0].old_path.as_deref(), Some("README"));
        assert!(
            history_diff(&history_repos(&f.0, &[])[0], &page.head, "[literal]")
                .unwrap()
                .patch
                .contains("rename")
        );
        assert!(run_git(&f.0, &["rm", "[literal]"]));
        assert!(run_git(&f.0, &["commit", "-qm", "delete"]));
        let page = history(&f.0, 50).unwrap();
        assert_eq!(
            history_files(&history_repos(&f.0, &[])[0], &page.head).unwrap()[0].kind,
            ChangeKind::Deleted
        );
        assert!(
            history_diff(&history_repos(&f.0, &[])[0], &page.head, "[literal]")
                .unwrap()
                .patch
                .contains("-hi")
        );
    }

    #[test]
    fn history_includes_branches_merges_and_detached_head() {
        let f = Fixture::new();
        assert!(f.repo("."));
        assert!(run_git(&f.0, &["branch", "side"]));
        f.write("main", "main");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "main change"]));
        let main = history(&f.0, 50).unwrap().head;
        assert!(run_git(&f.0, &["checkout", "-q", "side"]));
        f.write("side", "side");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "side change"]));
        assert_eq!(history(&f.0, 50).unwrap().commits.len(), 3);
        assert!(run_git(&f.0, &["merge", "--no-ff", "-qm", "merge", &main]));
        let page = history(&f.0, 50).unwrap();
        assert_eq!(page.commits[0].parents.len(), 2);
        let files = history_files(&history_repos(&f.0, &[])[0], &page.head).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "main");
        assert!(run_git(&f.0, &["checkout", "--detach", "-q", &page.head]));
        assert_eq!(history(&f.0, 50).unwrap().head, page.head);
    }

    #[test]
    fn history_diffs_binary_and_caps_large_files() {
        let f = Fixture::new();
        assert!(f.repo("."));
        f.write("binary", "a\0b");
        f.write("large", &"x\n".repeat(MAX_DIFF_BYTES));
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "files"]));
        let head = history(&f.0, 50).unwrap().head;
        assert!(
            history_diff(&history_repos(&f.0, &[])[0], &head, "binary")
                .unwrap()
                .binary
        );
        assert!(
            history_diff(&history_repos(&f.0, &[])[0], &head, "large")
                .unwrap()
                .truncated
        );
    }

    #[test]
    fn history_repositories_follow_worktree_mapping() {
        let f = Fixture::new();
        assert!(f.repo("project"));
        assert!(f.repo("external"));
        let root = f.0.join("project").canonicalize().unwrap();
        let external = f.0.join("external").canonicalize().unwrap();
        let target = f.0.join("task");
        assert!(run_git(
            &root,
            &["worktree", "add", "-qb", "task", target.to_str().unwrap()]
        ));
        let (mapped, components) = in_worktree(
            &root,
            vec![
                ("local".into(), root.clone()),
                ("external".into(), external.clone()),
            ],
            Some(target.to_str().unwrap()),
        )
        .unwrap();
        let repos = history_repos(&mapped, &components);
        assert_eq!(repos[0].root, target);
        // Other repositories are not mapped into a task worktree.
        assert!(!repos.iter().any(|g| g.root == external));
        assert!(
            history_repos(&root, &[("external".into(), external.clone())])
                .iter()
                .any(|g| g.root == external)
        );
        assert!(!repos.iter().any(|g| g.root == root));
        assert_eq!(history(&mapped, 50).unwrap().commits.len(), 1);
    }

    #[test]
    fn history_preserves_project_and_external_folder_grants() {
        let f = Fixture::new();
        assert!(f.repo("."));
        f.write("app/visible", "visible content");
        f.write("appish/secret", "private content");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "folders"]));
        assert!(f.repo("external"));
        f.write("external/shared/visible", "shared content");
        f.write("external/private/secret", "external private content");
        let external = f.0.join("external");
        assert!(run_git(&external, &["add", "."]));
        assert!(run_git(&external, &["commit", "-qm", "external folders"]));
        let root = f.0.join("app");
        let repos = history_repos(&root, &[("external".into(), external.join("shared"))]);
        assert_eq!(repos.len(), 2);
        for (group, visible, secret) in [
            (&repos[0], "app/visible", "appish/secret"),
            (&repos[1], "shared/visible", "private/secret"),
        ] {
            let head = history(&group.root, 50).unwrap().head;
            let files = history_files(group, &head).unwrap();
            assert_eq!(files.len(), 1);
            assert_eq!(files[0].path, visible);
            assert!(
                history_diff(group, &head, visible)
                    .unwrap()
                    .patch
                    .contains("content")
            );
            assert!(history_diff(group, &head, secret).is_err());
            // Explicitly granting the containing repo permits the sibling file.
            let whole_repo = history_repos(&group.root, &[]).remove(0);
            assert!(history_diff(&whole_repo, &head, secret).is_ok());
        }
    }

    #[test]
    fn history_preserves_folder_grants_in_linked_worktrees() {
        let f = Fixture::new();
        assert!(f.repo("project"));
        f.write("project/app/visible", "visible content");
        f.write("project/private/secret", "private content");
        let repo = f.0.join("project");
        assert!(run_git(&repo, &["add", "."]));
        assert!(run_git(&repo, &["commit", "-qm", "folders"]));
        let target = f.0.join("task");
        assert!(run_git(
            &repo,
            &["worktree", "add", "-qb", "task", target.to_str().unwrap()]
        ));
        let (root, components) =
            in_worktree(&repo.join("app"), vec![], Some(target.to_str().unwrap())).unwrap();
        let group = history_repos(&root, &components).remove(0);
        assert_eq!(group.root, target);
        let head = history(&group.root, 50).unwrap().head;
        let files = history_files(&group, &head).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "app/visible");
        assert!(history_diff(&group, &head, "private/secret").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn history_keeps_both_sections_of_a_file_type_change() {
        let f = Fixture::new();
        assert!(f.repo("."));
        fs::remove_file(f.0.join("README")).unwrap();
        std::os::unix::fs::symlink("target", f.0.join("README")).unwrap();
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "file becomes symlink"]));
        let group = history_repos(&f.0, &[]).remove(0);
        let head = history(&f.0, 50).unwrap().head;
        let files = history_files(&group, &head).unwrap();
        assert_eq!(files[0].kind, ChangeKind::TypeChanged);
        let diff = history_diff(&group, &head, "README").unwrap();
        assert!(diff.patch.contains("-hi"));
        assert!(diff.patch.contains("+target"));
    }

    #[test]
    fn history_rejects_renames_across_granted_boundaries() {
        let f = Fixture::new();
        assert!(f.repo("."));
        f.write("app/exported", "public content");
        f.write("private/imported", "private content");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "before renames"]));
        assert!(run_git(&f.0, &["mv", "app/exported", "private/exported"]));
        assert!(run_git(&f.0, &["mv", "private/imported", "app/imported"]));
        assert!(run_git(&f.0, &["commit", "-qm", "cross boundaries"]));
        let head = history(&f.0, 50).unwrap().head;
        let group = history_repos(&f.0.join("app"), &[]).remove(0);
        assert!(history_files(&group, &head).unwrap().is_empty());
        assert!(history_diff(&group, &head, "app/imported").is_err());
        assert!(history_diff(&group, &head, "private/exported").is_err());
    }

    #[test]
    fn history_selects_only_the_renamed_pair_when_old_path_is_a_directory() {
        let f = Fixture::new();
        assert!(f.repo("."));
        f.write("module", &"original line\n".repeat(100));
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "module file"]));
        fs::rename(f.0.join("module"), f.0.join("temporary")).unwrap();
        fs::create_dir(f.0.join("module")).unwrap();
        fs::rename(f.0.join("temporary"), f.0.join("module/index")).unwrap();
        f.write(
            "module/index",
            &format!("{}selected change\n", "original line\n".repeat(100)),
        );
        // Sort a large unrelated patch before the selected section to ensure
        // neither its content nor its truncation consumes the selected budget.
        f.write("module/aaa", &"unrelated secret\n".repeat(MAX_DIFF_BYTES));
        f.write("module/other", "other secret\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "file becomes directory"]));
        let group = history_repos(&f.0, &[]).remove(0);
        let head = history(&f.0, 50).unwrap().head;
        let files = history_files(&group, &head).unwrap();
        assert_eq!(
            files
                .iter()
                .find(|f| f.path == "module/index")
                .unwrap()
                .kind,
            ChangeKind::Renamed
        );
        let diff = history_diff(&group, &head, "module/index").unwrap();
        assert!(diff.patch.contains("rename from module\n"));
        assert!(diff.patch.contains("+selected change"));
        assert_eq!(diff.patch.matches("diff --git ").count(), 1);
        assert!(!diff.patch.contains("secret"));
        assert!(!diff.truncated);
    }

    #[test]
    fn history_selects_quoted_paths_independently_of_diff_configuration() {
        let f = Fixture::new();
        assert!(f.repo("."));
        let paths = [
            "a space",
            "[literal]",
            "a\tfile",
            "a\nfile",
            "a\"file",
            "a\\file",
            "café",
        ];
        for path in paths {
            f.write(path, "selected content\n");
        }
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "quoted paths"]));
        assert!(run_git(&f.0, &["config", "core.quotePath", "false"]));
        assert!(run_git(&f.0, &["config", "diff.noprefix", "true"]));
        assert!(run_git(&f.0, &["config", "diff.relative", "true"]));
        let group = history_repos(&f.0, &[]).remove(0);
        let head = history(&f.0, 50).unwrap().head;
        for path in paths {
            let diff = history_diff(&group, &head, path).unwrap();
            assert!(
                diff.patch.contains("+selected content"),
                "missing patch for {path:?}: {}",
                diff.patch
            );
            assert_eq!(diff.patch.matches("diff --git ").count(), 1);
        }
    }

    #[cfg(unix)]
    #[test]
    fn history_ignores_configured_signature_output() {
        let f = Fixture::new();
        assert!(f.repo("."));
        let key = f.0.join("signing_key");
        assert!(
            Command::new("ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", "", "-f"])
                .arg(&key)
                .status()
                .unwrap()
                .success()
        );
        let allowed = f.0.join("allowed_signers");
        fs::write(
            &allowed,
            format!(
                "t@t {}",
                fs::read_to_string(key.with_extension("pub")).unwrap()
            ),
        )
        .unwrap();
        for (name, value) in [
            ("gpg.format", "ssh"),
            ("gpg.ssh.program", "ssh-keygen"),
            ("user.signingkey", key.to_str().unwrap()),
            ("gpg.ssh.allowedSignersFile", allowed.to_str().unwrap()),
            ("log.showSignature", "true"),
        ] {
            assert!(run_git(&f.0, &["config", name, value]));
        }
        assert!(run_git(
            &f.0,
            &[
                "-c",
                "commit.gpgsign=true",
                "commit",
                "--allow-empty",
                "-qm",
                "signed commit"
            ]
        ));
        let raw = run(git(&f.0).args(["log", "-1", "--format=%H"])).unwrap();
        assert!(
            raw.contains("Good"),
            "signature verification did not run: {raw}"
        );
        let page = history(&f.0, 50).unwrap();
        assert_eq!(page.commits[0].hash, page.head);
        assert_eq!(page.commits[0].parents, [page.commits[1].hash.clone()]);
        assert_eq!(page.commits[0].message, "signed commit");
        let group = history_repos(&f.0, &[]).remove(0);
        assert!(history_files(&group, &page.commits[0].hash).is_ok());
    }

    #[test]
    fn history_empty_repository() {
        let f = Fixture::new();
        assert!(run_git(&f.0, &["init", "-q"]));
        assert!(history(&f.0, 50).unwrap().commits.is_empty());
    }

    /// [`diff`] of a listed file in the open worktree.
    fn d(root: &Path, c: &[(String, PathBuf)], id: &str, path: &str) -> Result<FileDiff> {
        renamed_diff(root, c, id, path, None)
    }

    fn renamed_diff(
        root: &Path,
        c: &[(String, PathBuf)],
        id: &str,
        path: &str,
        old_path: Option<&str>,
    ) -> Result<FileDiff> {
        let target = DiffTarget {
            component_id: id,
            path,
            old_path,
        };
        diff(root, c.to_vec(), None, target)
    }

    fn components(root: &Path, components: &[(&str, &str)]) -> Vec<(String, PathBuf)> {
        components
            .iter()
            .map(|(id, path)| ((*id).to_string(), normalize(&root.join(path))))
            .collect()
    }

    #[test]
    fn status_does_not_rewrite_the_index_to_refresh_file_stats() {
        let f = Fixture::new();
        if !f.repo("repo") {
            return;
        }
        let repo = f.0.join("repo");
        let index = repo.join(".git/index");
        let before = fs::read(&index).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(10));
        // Same content, changed stat: an ordinary status may update the index.
        f.write("repo/README", "hi");
        assert!(changed_paths(&repo).unwrap().is_empty());
        assert_eq!(fs::read(index).unwrap(), before);
    }

    #[test]
    fn owner_prefers_the_most_specific_folder() {
        let members = vec![
            ("root".to_string(), String::new()),
            ("web".to_string(), "apps/web/".to_string()),
        ];
        assert_eq!(owner_of("apps/web/src/a.ts", &members), Some("web"));
        assert_eq!(owner_of("apps/webby/a.ts", &members), Some("root"));
        assert_eq!(owner_of("README", &members), Some("root"));
    }

    #[test]
    fn counts_each_repo_under_a_plain_parent_folder() {
        let f = Fixture::new();
        if !(f.repo("web") && f.repo("api")) {
            return;
        }
        f.write("web/src/a.ts", "");
        f.write("api/x.py", "");
        f.write("api/y.py", "");
        let c = components(&f.0, &[("web", "web"), ("api", "api"), ("loose", "notes")]);
        fs::create_dir_all(f.0.join("notes")).unwrap();
        let s = status(&f.0, &c);
        assert_eq!(s.changes.get("web"), Some(&1));
        assert_eq!(s.changes.get("api"), Some(&2));
        assert_eq!(s.changes.get("loose"), None);
        assert_eq!(s.repos.get("web").map(String::as_str), Some("web"));
    }

    #[test]
    fn nested_repo_is_not_an_untracked_file_of_its_parent() {
        let f = Fixture::new();
        if !(f.repo(".") && f.repo("vendor/lib")) {
            return;
        }
        f.write("vendor/lib/changed.rs", "");
        let c = components(&f.0, &[("root", "."), ("lib", "vendor/lib")]);
        let s = status(&f.0, &c);
        assert_eq!(s.changes.get("root"), Some(&0));
        assert_eq!(s.changes.get("lib"), Some(&1));
        assert_eq!(s.repos.get("root"), None);
        assert_eq!(s.repos.get("lib").map(String::as_str), Some("lib"));
    }

    #[test]
    fn sibling_repo_outside_the_root_is_included() {
        let f = Fixture::new();
        if !(f.repo("shop") && f.repo("billing")) {
            return;
        }
        f.write("billing/src/pay.go", "");
        let root = f.0.join("shop");
        let c = components(&root, &[("shop", "."), ("billing", "../billing")]);
        let groups = group_by_repo(&c);
        assert_eq!(groups.len(), 2);
        assert_eq!(status(&root, &c).changes.get("billing"), Some(&1));
    }

    #[test]
    fn parses_porcelain_v2() {
        let out = [
            "1 .M N... 100644 100644 100644 abc abc src/a b.rs",
            "1 .M SC.. 160000 160000 160000 abc abc vendor/sub",
            "2 R. N... 100644 100644 100644 abc abc R100 new.rs",
            "old.rs",
            "u UU N... 100644 100644 100644 100644 a b c both.rs",
            "? notes.txt",
            "? vendor/lib/",
            "? build/",
            "",
        ]
        .join("\0");
        let entries = parse_porcelain_v2(&out, |dir| dir == "vendor/lib");
        let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(
            paths,
            ["src/a b.rs", "new.rs", "both.rs", "notes.txt", "build/"]
        );
        let kinds: Vec<ChangeKind> = entries.iter().map(|e| e.kind).collect();
        assert_eq!(
            kinds,
            [
                ChangeKind::Modified,
                ChangeKind::Renamed,
                ChangeKind::Conflicted,
                ChangeKind::Untracked,
                ChangeKind::Untracked,
            ]
        );
        assert_eq!(entries[1].old_path.as_deref(), Some("old.rs"));
        assert_eq!(entries[0].old_path, None);
    }

    #[test]
    fn kinds_compare_against_head() {
        assert_eq!(kind_of(".M"), ChangeKind::Modified);
        assert_eq!(kind_of("M."), ChangeKind::Modified);
        assert_eq!(kind_of("A."), ChangeKind::Added);
        assert_eq!(kind_of("AM"), ChangeKind::Added);
        assert_eq!(kind_of(".D"), ChangeKind::Deleted);
        assert_eq!(kind_of("D."), ChangeKind::Deleted);
        assert_eq!(kind_of("R."), ChangeKind::Renamed);
        assert_eq!(kind_of(".T"), ChangeKind::TypeChanged);
        assert_eq!(kind_of(".A"), ChangeKind::Added);
    }

    #[test]
    fn staged_then_deleted_files_compare_against_head() {
        let out = [
            "2 RD N... 100644 100644 000000 abc abc R100 new.rs",
            "old.rs",
            "1 AD N... 000000 100644 000000 000 def added.rs",
            "2 CD N... 100644 100644 000000 abc abc C100 copy.rs",
            "src.rs",
            "",
        ]
        .join("\0");
        let entries = parse_porcelain_v2(&out, |_| false);
        assert_eq!(
            entries,
            [Entry {
                path: "old.rs".to_string(),
                kind: ChangeKind::Deleted,
                old_path: None,
            }]
        );
    }

    #[test]
    fn a_path_both_deleted_and_untracked_is_listed_once() {
        let out = "1 D. N... 100644 000000 000000 abc 000 .env\0? .env\0";
        let entries = parse_porcelain_v2(out, |_| false);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].kind, ChangeKind::Deleted);

        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        assert!(run_git(&f.0, &["rm", "-q", "--cached", "README"]));
        let c = components(&f.0, &[("root", ".")]);
        let all = changes(&f.0, &c);
        assert_eq!(all["root"].len(), 1);
        assert_eq!(all["root"][0].kind, ChangeKind::Deleted);
        assert!(d(&f.0, &c, "root", "README").unwrap().patch.contains("-hi"));
    }

    #[test]
    fn project_scope_inside_a_larger_repo_only_queries_the_project_folder() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("elsewhere/big.txt", "x");
        f.write("code/parent/notes.md", "n");
        f.write("code/parent/[id]/page.tsx", "p");
        let root = f.0.join("code/parent");
        let all = changes(&root, &[]);
        let paths: Vec<&str> = all[PROJECT_SCOPE].iter().map(|c| c.path.as_str()).collect();
        assert_eq!(paths, ["[id]/page.tsx", "notes.md"]);
        assert!(!all.contains_key("elsewhere"));
        assert!(d(&root, &[], PROJECT_SCOPE, "[id]/page.tsx").is_ok());
        assert!(d(&root, &[], PROJECT_SCOPE, "../../elsewhere/big.txt").is_err());
    }

    #[test]
    fn component_changes_only_lists_that_component() {
        let f = Fixture::new();
        if !(f.repo("web") && f.repo("api")) {
            return;
        }
        f.write("web/a.ts", "x");
        f.write("api/b.py", "y");
        let c = components(&f.0, &[("web", "web"), ("api", "api")]);
        let web = component_changes(&f.0, &c, "web");
        assert_eq!(web.len(), 1);
        assert_eq!(web[0].path, "web/a.ts");
        assert!(component_changes(&f.0, &c, "missing").is_empty());
    }

    #[test]
    fn untracked_line_counts_follow_edits() {
        let f = Fixture::new();
        f.write("a.txt", "one\n");
        let path = f.0.join("a.txt");
        assert_eq!(cached_line_count(&path), Some(1));
        f.write("a.txt", "one\ntwo\nthree\n");
        assert_eq!(cached_line_count(&path), Some(3));
    }

    /// Run git in `dir` with a throwaway identity; false if it failed.
    fn run_git(dir: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t"])
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .output()
            .is_ok_and(|o| o.status.success())
    }

    #[test]
    fn changes_list_files_per_component_with_project_paths() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("README", "changed");
        f.write("apps/web/new.ts", "x");
        let c = components(&f.0, &[("root", "."), ("web", "apps/web")]);
        let all = changes(&f.0, &c);
        let root: Vec<_> = all["root"]
            .iter()
            .map(|c| (c.path.as_str(), c.kind))
            .collect();
        assert_eq!(root, [("README", ChangeKind::Modified)]);
        let web = &all["web"];
        assert_eq!(web.len(), 1);
        assert_eq!(web[0].path, "apps/web/new.ts");
        assert_eq!(web[0].kind, ChangeKind::Untracked);
        assert!(web[0].modified_ms.is_some());
    }

    #[test]
    fn changes_use_paths_relative_to_the_project_for_sibling_repos() {
        let f = Fixture::new();
        if !(f.repo("shop") && f.repo("billing")) {
            return;
        }
        fs::remove_file(f.0.join("billing/README")).unwrap();
        let root = f.0.join("shop");
        let c = components(&root, &[("shop", "."), ("billing", "../billing")]);
        let all = changes(&root, &c);
        assert!(all["shop"].is_empty());
        assert_eq!(all["billing"][0].path, "../billing/README");
        assert_eq!(all["billing"][0].kind, ChangeKind::Deleted);
        assert_eq!(all["billing"][0].modified_ms, None);
    }

    #[test]
    fn diffs_modified_untracked_and_renamed_files() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("README", "bye");
        f.write("new.txt", "fresh\n");
        let c = components(&f.0, &[("root", ".")]);
        let modified = d(&f.0, &c, "root", "README").unwrap();
        assert!(modified.patch.contains("-hi"), "{}", modified.patch);
        assert!(modified.patch.contains("+bye"), "{}", modified.patch);
        assert!(!modified.binary && !modified.truncated);
        let added = d(&f.0, &c, "root", "new.txt").unwrap();
        assert!(added.patch.contains("+fresh"), "{}", added.patch);

        f.write("README", "hi");
        assert!(run_git(&f.0, &["mv", "README", "README.md"]));
        let renamed = &changes(&f.0, &c)["root"];
        assert_eq!(renamed[0].kind, ChangeKind::Renamed);
        assert_eq!(renamed[0].old_path.as_deref(), Some("README"));
        let patch = renamed_diff(&f.0, &c, "root", "README.md", Some("README"))
            .unwrap()
            .patch;
        assert!(patch.contains("rename from README"), "{patch}");
    }

    #[test]
    fn diff_rejects_paths_that_are_not_listed_changes() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("apps/web/a.ts", "x");
        let c = components(&f.0, &[("root", "."), ("web", "apps/web")]);
        assert!(d(&f.0, &c, "root", "README").is_err());
        assert!(d(&f.0, &c, "root", "/etc/passwd").is_err());
        // Listed, but owned by the nested component.
        assert!(d(&f.0, &c, "root", "apps/web/a.ts").is_err());
        assert!(d(&f.0, &c, "web", "apps/web/a.ts").is_ok());
    }

    #[test]
    fn diff_works_before_the_first_commit_and_flags_binaries() {
        let f = Fixture::new();
        if !run_git(&f.0, &["init", "-q"]) {
            return;
        }
        f.write("a.txt", "one\n");
        fs::write(f.0.join("blob.bin"), [0u8, 159, 146, 150, 0, 1]).unwrap();
        assert!(run_git(&f.0, &["add", "."]));
        let c = components(&f.0, &[("root", ".")]);
        let text = d(&f.0, &c, "root", "a.txt").unwrap();
        assert!(text.patch.contains("+one"), "{}", text.patch);
        assert!(d(&f.0, &c, "root", "blob.bin").unwrap().binary);
    }

    #[test]
    fn review_flags_components_that_depend_on_changes() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("lib/x.rs", "");
        fs::create_dir_all(f.0.join("app")).unwrap();
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p",
            "root": f.0.display().to_string(),
            "components": [
                { "id": "lib", "name": "lib", "path": "lib" },
                { "id": "app", "name": "app", "path": "app" },
            ],
            "links": [{ "id": "l", "source": "app", "target": "lib" }],
        }))
        .unwrap();
        let c = components(&f.0, &[("lib", "lib"), ("app", "app")]);
        let r = review(&project, c.clone(), None, None).unwrap();
        assert_eq!(r.changes["lib"].len(), 1);
        assert!(r.changes["app"].is_empty());
        assert_eq!(
            r.affected,
            [Affected {
                id: "app".into(),
                via: vec!["lib".into()]
            }]
        );
    }

    #[test]
    fn review_branch_attributes_commits_in_a_project_subfolder() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        assert!(run_git(&f.0, &["branch", "base"]));
        f.write("proj/lib/x.rs", "");
        f.write("outside.txt", "");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "work"]));
        let root = f.0.join("proj");
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p",
            "root": root.display().to_string(),
            "components": [{ "id": "lib", "name": "lib", "path": "lib" }],
        }))
        .unwrap();
        let c = components(&root, &[("lib", "lib")]);
        let r = review(&project, c, None, Some("base")).unwrap();
        assert!(r.ahead);
        assert_eq!(
            r.changes["lib"].iter().map(|f| &f.path).collect::<Vec<_>>(),
            ["lib/x.rs"]
        );
        assert!(
            r.changes
                .values()
                .flatten()
                .all(|f| f.path != "outside.txt")
        );
    }

    fn selected(root: &Path, name: &str) -> ChangedFile {
        changes(root, &[])
            .into_values()
            .flatten()
            .find(|f| f.path == name)
            .unwrap()
    }
    fn discard(root: &Path, name: &str) {
        let change = selected(root, name);
        let token = discard_change(root, vec![], None, &change, None).unwrap();
        discard_change(root, vec![], None, &change, Some(&token)).unwrap();
    }

    #[test]
    fn discard_restores_index_and_worktree_without_touching_other_files() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("README", "staged");
        f.write("keep", "preserve");
        assert!(run_git(&f.0, &["add", "."]));
        f.write("README", "later edit");
        discard(&f.0, "README");
        assert_eq!(std::fs::read_to_string(f.0.join("README")).unwrap(), "hi");
        assert_eq!(selected(&f.0, "keep").kind, ChangeKind::Added);
        std::fs::remove_file(f.0.join("README")).unwrap();
        discard(&f.0, "README");
        assert_eq!(std::fs::read_to_string(f.0.join("README")).unwrap(), "hi");
        discard(&f.0, "keep");
        assert!(!f.0.join("keep").exists());
        assert!(changes(&f.0, &[]).values().all(Vec::is_empty));
    }

    #[test]
    fn discard_rename_refuses_an_occupied_source_and_restores_both_paths() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        assert!(run_git(&f.0, &["mv", "README", "moved"]));
        let change = selected(&f.0, "moved");
        assert_eq!(change.kind, ChangeKind::Renamed);
        f.write("README", "independent");
        assert!(discard_change(&f.0, vec![], None, &change, None).is_err());
        assert_eq!(
            std::fs::read_to_string(f.0.join("README")).unwrap(),
            "independent"
        );
        std::fs::remove_file(f.0.join("README")).unwrap();
        discard(&f.0, "moved");
        assert!(!f.0.join("moved").exists());
        assert!(changes(&f.0, &[]).values().all(Vec::is_empty));
    }

    #[test]
    fn discard_matches_literal_untracked_file_and_rejects_intervening_writes() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("[a]", "one");
        f.write("a", "other");
        let mut change = selected(&f.0, "[a]");
        let token = discard_change(&f.0, vec![], None, &change, None).unwrap();
        f.write("[a]", "two");
        assert!(discard_change(&f.0, vec![], None, &change, Some(&token)).is_err());
        change.path = "../a".into();
        assert!(discard_change(&f.0, vec![], None, &change, None).is_err());
        discard(&f.0, "[a]");
        assert!(f.0.join("a").exists());
        assert!(!f.0.join("[a]").exists());
    }

    #[test]
    fn discard_matches_literal_tracked_glob_name_without_touching_matching_sibling() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("[a]", "base-bracket");
        f.write("a", "base-plain");
        assert!(run_git(&f.0, &["add", "--", "[a]", "a"]));
        assert!(run_git(&f.0, &["commit", "-qm", "glob names"]));
        f.write("[a]", "edited-bracket");
        f.write("a", "edited-plain");
        discard(&f.0, "[a]");
        assert_eq!(
            std::fs::read_to_string(f.0.join("[a]")).unwrap(),
            "base-bracket"
        );
        assert_eq!(
            std::fs::read_to_string(f.0.join("a")).unwrap(),
            "edited-plain"
        );
    }

    #[test]
    fn discard_rejects_a_directory_replaced_by_one_file() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("dir/keep", "saved");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "tree"]));
        assert!(run_git(&f.0, &["rm", "-r", "dir"]));
        f.write("dir", "replacement");
        assert!(run_git(&f.0, &["add", "dir"]));
        let change = selected(&f.0, "dir");
        assert!(discard_change(&f.0, vec![], None, &change, None).is_err());
        assert_eq!(fs::read_to_string(f.0.join("dir")).unwrap(), "replacement");
    }

    #[test]
    fn discard_is_confined_to_the_reviewed_worktree() {
        let f = Fixture::new();
        if !f.repo("main") {
            return;
        }
        let root = f.0.join("main");
        let linked = f.0.join("linked");
        assert!(run_git(
            &root,
            &["worktree", "add", "--detach", "../linked"]
        ));
        f.write("linked/README", "linked");
        f.write("main/README", "main");
        let change = selected(&linked, "README");
        let path = linked.to_str();
        let token = discard_change(&root, vec![], path, &change, None).unwrap();
        discard_change(&root, vec![], path, &change, Some(&token)).unwrap();
        assert_eq!(
            std::fs::read_to_string(linked.join("README")).unwrap(),
            "hi"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("README")).unwrap(),
            "main"
        );
    }

    #[test]
    fn review_accepts_a_commit_id_as_base() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("file.txt", "base");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "base"]));
        let start = run(git(&f.0).args(["rev-parse", "HEAD"])).unwrap();
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p", "root": f.0.display().to_string(), "components": [],
        }))
        .unwrap();
        let r = review(&project, vec![], None, Some(&start)).unwrap();
        assert!(!r.ahead);
        f.write("file.txt", "work");
        assert!(run_git(&f.0, &["commit", "-qam", "work"]));
        let r = review(&project, vec![], None, Some(&start)).unwrap();
        assert!(r.ahead);
        assert!(r.uncommitted.is_empty());
        f.write("file.txt", "pending");
        let r = review(&project, vec![], None, Some(&start)).unwrap();
        assert_eq!(r.uncommitted[PROJECT_SCOPE][0].path, "file.txt");
    }

    #[test]
    fn review_branch_ignores_commits_outside_the_project() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("proj/file.txt", "base");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "base"]));
        assert!(run_git(&f.0, &["branch", "base"]));
        f.write("outside.txt", "unrelated work");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "outside"]));
        let root = f.0.join("proj");
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p", "root": root.display().to_string(), "components": [],
        }))
        .unwrap();
        let r = review(&project, vec![], None, Some("base")).unwrap();
        assert!(!r.ahead);
        assert!(r.changes.values().all(Vec::is_empty));
        // Unmapped project files still count, even if a later commit reverts them.
        f.write("proj/file.txt", "work");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "inside"]));
        f.write("proj/file.txt", "base");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "revert"]));
        let r = review(&project, vec![], None, Some("base")).unwrap();
        assert!(r.ahead);
    }

    #[test]
    fn review_branch_counts_commits_in_external_components_even_after_reverting() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("proj/file.txt", "base");
        f.write("shared/file.txt", "base");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "base"]));
        assert!(run_git(&f.0, &["branch", "base"]));
        let root = f.0.join("proj");
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p", "root": root.display().to_string(),
            "components": [{ "id": "shared", "name": "shared", "path": "../shared" }],
        }))
        .unwrap();
        let c = components(&root, &[("shared", "../shared")]);
        assert!(
            !review(&project, c.clone(), None, Some("base"))
                .unwrap()
                .ahead
        );
        f.write("shared/file.txt", "work");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "shared work"]));
        let review = review(&project, c.clone(), None, Some("base")).unwrap();
        assert!(review.ahead);
        assert_eq!(review.changes["shared"][0].path, "../shared/file.txt");
        f.write("shared/file.txt", "base");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "revert shared work"]));
        let review = self::review(&project, c, None, Some("base")).unwrap();
        assert!(review.ahead);
        assert!(review.changes.values().all(Vec::is_empty));
    }

    #[test]
    fn review_branch_keeps_committed_kinds_and_renames_in_order() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("lib/gone.rs", "gone\n");
        f.write("lib/old.rs", "a long enough line to detect a rename\n");
        f.write("lib/same.rs", "one\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "base"]));
        assert!(run_git(&f.0, &["branch", "base"]));
        assert!(run_git(&f.0, &["rm", "-q", "lib/gone.rs"]));
        assert!(run_git(&f.0, &["mv", "lib/old.rs", "lib/new.rs"]));
        f.write("lib/added.rs", "");
        f.write("lib/same.rs", "two\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "work"]));
        f.write("lib/b.rs", "");
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p",
            "root": f.0.display().to_string(),
            "components": [{ "id": "lib", "name": "lib", "path": "lib" }],
        }))
        .unwrap();
        let c = components(&f.0, &[("lib", "lib")]);
        let r = review(&project, c, None, Some("base")).unwrap();
        let files = r.changes["lib"]
            .iter()
            .map(|f| (f.path.as_str(), f.kind, f.old_path.as_deref()))
            .collect::<Vec<_>>();
        assert_eq!(
            files,
            [
                ("lib/added.rs", ChangeKind::Added, None),
                ("lib/b.rs", ChangeKind::Untracked, None),
                ("lib/gone.rs", ChangeKind::Deleted, None),
                ("lib/new.rs", ChangeKind::Renamed, Some("lib/old.rs")),
                ("lib/same.rs", ChangeKind::Modified, None),
            ]
        );
        let c = components(&f.0, &[("lib", "lib")]);
        for file in &r.changes["lib"] {
            let target = DiffTarget {
                component_id: "lib",
                path: &file.path,
                old_path: file.old_path.as_deref(),
            };
            let patch = diff_with_base(&f.0, c.clone(), None, target, Some("base"))
                .unwrap()
                .patch;
            assert!(file.added.is_some() && file.removed.is_some());
            if file.kind == ChangeKind::Deleted {
                assert!(patch.contains("-gone"));
            }
            if file.kind == ChangeKind::Renamed {
                assert!(patch.contains("rename from lib/old.rs"));
            }
        }
    }

    #[test]
    fn branch_comparison_lists_recreated_untracked_paths_once_with_current_content() {
        let f = Fixture::new();
        assert!(f.repo("."));
        f.write("lib/file", "original\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "base"]));
        assert!(run_git(&f.0, &["branch", "base"]));
        assert!(run_git(&f.0, &["rm", "-q", "lib/file"]));
        assert!(run_git(&f.0, &["commit", "-qm", "delete file"]));
        f.write("lib/file", "recreated\ncontent\n");
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p", "root": f.0.display().to_string(),
            "components": [{"id": "lib", "name": "lib", "path": "lib"}],
        }))
        .unwrap();
        let c = components(&f.0, &[("lib", "lib")]);
        let r = review(&project, c.clone(), None, Some("base")).unwrap();
        let files = &r.changes["lib"];
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "lib/file");
        assert_eq!(files[0].kind, ChangeKind::Untracked);
        assert_eq!((files[0].added, files[0].removed), (Some(2), Some(0)));
        let target = DiffTarget {
            component_id: "lib",
            path: &files[0].path,
            old_path: files[0].old_path.as_deref(),
        };
        let patch = diff_with_base(&f.0, c, None, target, Some("base"))
            .unwrap()
            .patch;
        assert!(patch.contains("+recreated\n+content\n"));
        assert!(!patch.contains("-original"));
    }

    #[test]
    fn branch_comparison_keeps_conflicts_until_the_index_is_resolved() {
        let f = Fixture::new();
        assert!(f.repo("."));
        f.write("lib/file", "base\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "base"]));
        assert!(run_git(&f.0, &["branch", "base"]));
        assert!(run_git(&f.0, &["branch", "incoming"]));
        assert!(run_git(&f.0, &["checkout", "-qb", "work"]));
        f.write("lib/file", "ours\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "ours"]));
        assert!(run_git(&f.0, &["checkout", "-q", "incoming"]));
        f.write("lib/file", "theirs\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "theirs"]));
        assert!(run_git(&f.0, &["checkout", "-q", "work"]));
        assert!(!run_git(&f.0, &["merge", "incoming"]));
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p", "root": f.0.display().to_string(),
            "components": [{"id": "lib", "name": "lib", "path": "lib"}],
        }))
        .unwrap();
        let c = components(&f.0, &[("lib", "lib")]);
        let target = DiffTarget {
            component_id: "lib",
            path: "lib/file",
            old_path: None,
        };
        for content in [None, Some("base\n")] {
            if let Some(content) = content {
                f.write("lib/file", content);
            }
            let r = review(&project, c.clone(), None, Some("base")).unwrap();
            assert_eq!(r.changes["lib"].len(), 1);
            assert_eq!(r.changes["lib"][0].kind, ChangeKind::Conflicted);
            let patch = diff_with_base(&f.0, c.clone(), None, target, Some("base"))
                .unwrap()
                .patch;
            if content.is_some() {
                assert!(patch.is_empty());
            } else {
                assert!(patch.contains("+<<<<<<< HEAD"));
            }
        }
        assert!(run_git(&f.0, &["add", "lib/file"]));
        let r = review(&project, c, None, Some("base")).unwrap();
        assert!(r.changes["lib"].is_empty());
    }

    #[test]
    fn branch_comparison_tracks_net_worktree_content_and_checks_access() {
        let f = Fixture::new();
        assert!(f.repo("."));
        f.write("lib/file", "base\n");
        f.write("lib/reverted", "base\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "base"]));
        assert!(run_git(&f.0, &["branch", "base"]));
        f.write("lib/file", "committed\n");
        f.write("lib/reverted", "committed\n");
        assert!(run_git(&f.0, &["add", "."]));
        assert!(run_git(&f.0, &["commit", "-qm", "branch"]));
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p", "root": f.0.display().to_string(),
            "components": [{"id": "lib", "name": "lib", "path": "lib"}],
        }))
        .unwrap();
        let c = components(&f.0, &[("lib", "lib")]);
        let target = DiffTarget {
            component_id: "lib",
            path: "lib/file",
            old_path: None,
        };
        let clean = review(&project, c.clone(), None, Some("base")).unwrap();
        assert_eq!(clean.changes["lib"].len(), 2);
        assert_eq!(clean.changes["lib"][0].added, Some(1));
        assert!(
            diff_with_base(&f.0, c.clone(), None, target, Some("base"))
                .unwrap()
                .patch
                .contains("+committed")
        );
        assert!(diff(&f.0, c.clone(), None, target).is_err());
        f.write("lib/file", "staged\n");
        assert!(run_git(&f.0, &["add", "lib/file"]));
        f.write("lib/file", "current\nextra\n");
        f.write("lib/reverted", "base\n");
        f.write("lib/untracked", "new\n");
        let mixed = review(&project, c.clone(), None, Some("base")).unwrap();
        assert_eq!(mixed.changes["lib"].len(), 2);
        assert_eq!(mixed.changes["lib"][0].added, Some(2));
        assert_eq!(mixed.changes["lib"][0].removed, Some(1));
        assert_eq!(mixed.changes["lib"][1].kind, ChangeKind::Untracked);
        let patch = diff_with_base(&f.0, c.clone(), None, target, Some("base"))
            .unwrap()
            .patch;
        assert!(patch.contains("-base") && patch.contains("+current"));
        assert!(!patch.contains("staged") && !patch.contains("committed"));
        assert!(review(&project, c.clone(), None, Some("missing")).is_err());
        assert!(diff_with_base(&f.0, c.clone(), None, target, Some("missing")).is_err());
        let denied = DiffTarget {
            component_id: "other",
            ..target
        };
        assert!(diff_with_base(&f.0, c, None, denied, Some("base")).is_err());
    }

    #[test]
    fn branch_base_only_applies_to_project_repo_and_follows_linked_worktrees() {
        let f = Fixture::new();
        assert!(f.repo("project"));
        assert!(f.repo("external"));
        let root = f.0.join("project");
        let external = f.0.join("external");
        assert!(run_git(&root, &["branch", "base"]));
        f.write("project/README", "branch change\n");
        assert!(run_git(&root, &["add", "."]));
        assert!(run_git(&root, &["commit", "-qm", "change"]));
        f.write("external/README", "external committed\n");
        assert!(run_git(&external, &["add", "."]));
        assert!(run_git(&external, &["commit", "-qm", "external change"]));
        f.write("external/local", "uncommitted\n");
        let project: Project = serde_json::from_value(serde_json::json!({
            "name": "p", "root": root.display().to_string(),
            "components": [{"id": "external", "name": "external", "path": "../external"}],
        }))
        .unwrap();
        let c = components(&root, &[("external", "../external")]);
        let r = review(&project, c.clone(), None, Some("base")).unwrap();
        assert_eq!(r.changes["external"].len(), 1);
        assert_eq!(r.changes["external"][0].path, "../external/local");
        let target = DiffTarget {
            component_id: "external",
            path: "../external/local",
            old_path: None,
        };
        assert!(
            diff_with_base(&root, c.clone(), None, target, Some("base"))
                .unwrap()
                .patch
                .contains("+uncommitted")
        );
        let linked = f.0.join("linked");
        assert!(run_git(
            &root,
            &["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]
        ));
        let path = linked.to_str().unwrap();
        let r = review(&project, c.clone(), Some(path), Some("base")).unwrap();
        assert_eq!(r.changes[PROJECT_SCOPE][0].path, "README");
        let target = DiffTarget {
            component_id: PROJECT_SCOPE,
            path: "README",
            old_path: None,
        };
        assert!(
            diff_with_base(&root, c.clone(), Some(path), target, Some("base"))
                .unwrap()
                .patch
                .contains("+branch change")
        );
        let denied = DiffTarget {
            path: "../external/README",
            ..target
        };
        assert!(diff_with_base(&root, c.clone(), None, denied, Some("base")).is_err());
        assert!(
            diff_with_base(&root, c, Some(f.0.to_str().unwrap()), target, Some("base")).is_err()
        );
    }

    #[test]
    fn large_diffs_are_truncated() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("big.txt", &"line of text\n".repeat(MAX_DIFF_BYTES / 8));
        let c = components(&f.0, &[("root", ".")]);
        let big = d(&f.0, &c, "root", "big.txt").unwrap();
        assert!(big.truncated);
        assert_eq!(big.patch.len(), MAX_DIFF_BYTES);
    }

    #[test]
    fn files_no_component_contains_belong_to_the_project_scope() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("README", "one\ntwo\n");
        f.write("apps/web/new.ts", "a\nb\nc");
        let c = components(&f.0, &[("web", "apps/web")]);
        let all = changes(&f.0, &c);
        let project = &all[PROJECT_SCOPE];
        assert_eq!(project.len(), 1);
        assert_eq!(project[0].path, "README");
        assert_eq!((project[0].added, project[0].removed), (Some(2), Some(1)));
        let web = &all["web"];
        assert_eq!((web[0].added, web[0].removed), (Some(3), Some(0)));
        assert_eq!(status(&f.0, &c).changes.get(PROJECT_SCOPE), Some(&1));
        assert!(
            d(&f.0, &c, PROJECT_SCOPE, "README")
                .unwrap()
                .patch
                .contains("+two")
        );
        assert!(d(&f.0, &c, PROJECT_SCOPE, "apps/web/new.ts").is_err());

        let project = Project {
            worktree_setup: None,
            instances: None,
            schema_version: crate::model::SCHEMA_VERSION,
            name: "p".into(),
            root: f.0.to_string_lossy().into_owned(),
            components: Vec::new(),
            links: Vec::new(),
            groups: vec![],
        };
        assert!(
            review(&project, c.clone(), None, None)
                .unwrap()
                .affected
                .is_empty()
        );
    }

    #[test]
    fn a_component_at_the_root_keeps_root_files() {
        let f = Fixture::new();
        if !f.repo(".") {
            return;
        }
        f.write("README", "changed");
        let c = components(&f.0, &[("root", ".")]);
        let all = changes(&f.0, &c);
        assert!(!all.contains_key(PROJECT_SCOPE));
        assert_eq!(all["root"].len(), 1);
    }

    #[test]
    fn numstat_handles_renames_and_binaries() {
        let counts = parse_numstat("3\t1\ta.txt\0-\t-\tlogo.png\x002\t0\t\0old.rs\0new.rs\0");
        assert_eq!(counts.get("a.txt"), Some(&(3, 1)));
        assert_eq!(counts.get("logo.png"), None);
        assert_eq!(counts.get("new.rs"), Some(&(2, 0)));
        assert_eq!(counts.len(), 2);
    }

    #[test]
    fn parses_worktree_list() {
        let list = parse_worktrees(
            "worktree /r\nHEAD abc\nbranch refs/heads/main\n\n\
             worktree /w\nHEAD def\ndetached\nlocked\n\n\
             worktree /b\nbare\n",
        );
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[1].path, "/w");
        assert_eq!(list[1].head, "def");
        assert_eq!(list[1].branch, None);
        assert!(list[2].bare);
    }

    #[test]
    fn reviews_changes_in_another_worktree() {
        let f = Fixture::new();
        if !f.repo("main") {
            return;
        }
        let main = f.0.join("main");
        f.write("main/apps/web/a.ts", "x");
        let commit = |args: &[&str]| {
            Command::new("git")
                .arg("-C")
                .arg(&main)
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .is_ok_and(|o| o.status.success())
        };
        assert!(commit(&["add", "."]) && commit(&["commit", "-qm", "web"]));
        let wt_dir = f.0.join("wt");
        assert!(commit(&[
            "worktree",
            "add",
            "-q",
            "-b",
            "feature",
            wt_dir.to_str().unwrap()
        ]));
        f.write("wt/apps/web/a.ts", "y\n");
        f.write("wt/notes.md", "n");

        let list = worktrees(&main);
        assert_eq!(list.len(), 2);
        assert!(list[0].main && list[0].current);
        let wt = &list[1];
        assert_eq!(wt.branch.as_deref(), Some("feature"));
        assert!(!wt.main && !wt.current);
        let names = branches(&main).unwrap();
        assert_eq!(names.len(), 2);
        assert!(names.iter().any(|b| b == "feature"));

        let c = components(&main, &[("web", "apps/web")]);
        // The current worktree is unchanged.
        assert!(changes(&main, &c)["web"].is_empty());
        let (root, mapped) = in_worktree(&main, c.clone(), Some(&wt.path)).unwrap();
        let target = DiffTarget {
            component_id: "web",
            path: "apps/web/a.ts",
            old_path: None,
        };
        let through = diff(&main, c.clone(), Some(&wt.path), target).unwrap();
        assert!(through.patch.contains("+y"), "{}", through.patch);
        assert_eq!(root, wt_dir.canonicalize().unwrap());
        let all = changes(&root, &mapped);
        assert_eq!(all["web"][0].path, "apps/web/a.ts");
        assert_eq!(all[PROJECT_SCOPE][0].path, "notes.md");
        assert!(
            d(&root, &mapped, "web", "apps/web/a.ts")
                .unwrap()
                .patch
                .contains("+y")
        );

        assert!(in_worktree(&main, c.clone(), Some(f.0.to_str().unwrap())).is_err());
        let (same, _) = in_worktree(&main, c, Some(&list[0].path)).unwrap();
        assert_eq!(same, main);
    }

    #[test]
    fn worktree_fingerprint_tracks_head_modifications_untracked_and_non_git() {
        let non_git =
            std::env::temp_dir().join(format!("patchbay-nongit-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&non_git).unwrap();
        assert_eq!(worktree_fingerprint(&non_git).unwrap(), None);
        std::fs::remove_dir_all(&non_git).unwrap();

        let f = Fixture::new();
        run_git(&f.0, &["init", "-q", "-b", "main"]);
        run_git(
            &f.0,
            &[
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "user.name=Test",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "init",
            ],
        );
        let initial = worktree_fingerprint(&f.0).unwrap().unwrap();
        assert!(initial.head.is_some());
        assert!(initial.entries.is_empty());

        std::fs::write(f.0.join("new.txt"), "hello").unwrap();
        let dirty = worktree_fingerprint(&f.0).unwrap().unwrap();
        assert_eq!(dirty.head, initial.head);
        assert!(dirty.entries.iter().any(|e| e.ends_with("new.txt")));
        std::fs::write(f.0.join("new.txt"), "hello again").unwrap();
        assert_ne!(dirty, worktree_fingerprint(&f.0).unwrap().unwrap());

        run_git(&f.0, &["add", "new.txt"]);
        run_git(&f.0, &["commit", "-q", "-m", "add new"]);
        let committed = worktree_fingerprint(&f.0).unwrap().unwrap();
        assert_ne!(committed.head, initial.head);
        assert!(committed.entries.is_empty());
    }
}
