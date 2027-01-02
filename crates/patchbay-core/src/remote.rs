//! Keeping a checkout's current branch in sync with its remote: how far it is
//! ahead of or behind its upstream, and fetch, pull, and push.
//!
//! Network commands never prompt. Credentials come from the user's own Git
//! setup (a credential helper such as `gh auth setup-git`, or SSH keys), and a
//! command that would ask for them fails with a message saying so.

use crate::branches::ensure_no_operation;
use crate::git::{git, printed_path, run};
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

/// How long a fetch may run before it is stopped.
const FETCH_TIMEOUT: Duration = Duration::from_secs(120);
/// Push and pull also run hooks and checkout filters (Git LFS), which can be slow.
pub(crate) const HOOK_TIMEOUT: Duration = Duration::from_secs(600);
/// How long to keep reading output after Git exits. A helper it started (an
/// SSH connection master) can hold the pipes open long after.
const DRAIN_GRACE: Duration = Duration::from_secs(2);

/// The current branch and how it compares with its upstream.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    /// The checked-out branch; `None` when HEAD is detached.
    pub branch: Option<String>,
    /// The remote-tracking branch, such as `origin/main`.
    pub upstream: Option<String>,
    /// The configured upstream, such as `origin/feature`, when its
    /// remote-tracking branch does not exist (pruned, or never fetched).
    pub missing_upstream: Option<String>,
    /// The remote that fetch uses: the configured upstream's remote, otherwise
    /// `origin`, otherwise the only remote.
    pub remote: Option<String>,
    /// Commits on the branch that the upstream does not have.
    pub ahead: u32,
    /// Commits on the upstream that the branch does not have.
    pub behind: u32,
    /// When this checkout last fetched, in Unix milliseconds.
    pub last_fetch_ms: Option<u64>,
    /// Where Push sends the branch, such as `fork/feature`; `None` when it can't.
    pub push_to: Option<String>,
    /// Why Push would be refused.
    pub push_refused: Option<String>,
    /// Commits the push target lacks; `None` when it doesn't exist yet, so
    /// Push publishes the branch.
    pub unpushed: Option<u32>,
    /// Commits on the push target that the branch lacks, so a push would be rejected.
    pub push_behind: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncAction {
    Fetch,
    Pull,
    Push,
}

/// The current branch of `repo` compared with its upstream and its push
/// target, from local refs only. Counts are as fresh as the last fetch.
///
/// # Errors
/// Fails when `repo` is not a Git checkout.
pub fn sync_status(repo: &Path) -> Result<SyncStatus> {
    run(git(repo).args(["rev-parse", "--git-dir"]))?;
    let branch = run(git(repo).args(["symbolic-ref", "-q", "--short", "HEAD"]))
        .ok()
        .filter(|b| !b.is_empty());
    let tracked = branch.as_deref().and_then(|b| tracked_remote(repo, b));
    let merge = branch.as_deref().and_then(|b| merge_ref(repo, b));
    let upstream = tracked
        .as_ref()
        .and_then(|_| {
            run(git(repo).args([
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "@{upstream}",
            ]))
            .ok()
        })
        .filter(|u| !u.is_empty());
    let born = has_commits(repo);
    let (ahead, behind) = if born && upstream.is_some() {
        counts(repo, "@{upstream}")?
    } else {
        (0, 0)
    };
    let missing_upstream = match (&tracked, &merge, &upstream) {
        (Some(remote), Some(merge), None) => Some(format!(
            "{remote}/{}",
            merge.strip_prefix("refs/heads/").unwrap_or(merge)
        )),
        _ => None,
    };
    let remote = tracked.or_else(|| default_remote(repo));
    let mut status = SyncStatus {
        branch,
        upstream,
        missing_upstream,
        remote,
        ahead,
        behind,
        last_fetch_ms: last_fetch(repo),
        ..SyncStatus::default()
    };
    match push_plan(repo, &status) {
        Ok(plan) => {
            let branch = status.branch.as_deref().unwrap_or_default();
            let target = format!("refs/remotes/{}/{branch}", plan.remote);
            if born && run(git(repo).args(["rev-parse", "--verify", "-q", &target])).is_ok() {
                let (unpushed, behind) = counts(repo, &target)?;
                status.unpushed = Some(unpushed);
                status.push_behind = behind;
            }
            status.push_to = Some(format!("{}/{branch}", plan.remote));
        }
        Err(reason) => status.push_refused = Some(reason),
    }
    Ok(status)
}

/// Where and how Push sends the current branch.
struct PushPlan {
    remote: String,
    set_upstream: bool,
}

/// Push only updates the remote branch of the same name, on the branch's push
/// remote (`branch.<name>.pushRemote`, `remote.pushDefault`, then the
/// upstream's remote). Like `push.default=simple`, it never moves a remote
/// branch of another name.
fn push_plan(repo: &Path, status: &SyncStatus) -> std::result::Result<PushPlan, String> {
    let branch = status
        .branch
        .as_deref()
        .ok_or("Check out a branch to push")?;
    if let Some(missing) = &status.missing_upstream {
        return Err(format!(
            "{branch} tracks {missing}, which no longer exists. Fetch, or push it from a terminal."
        ));
    }
    if let Some(local) = local_upstream(repo, branch) {
        return Err(format!(
            "{branch} tracks the local branch {local}, so Push won't replace that upstream. \
             Push from a terminal to choose the remote branch."
        ));
    }
    if !has_commits(repo) {
        return Err(format!("{branch} has no commits to push yet"));
    }
    let remote = push_remote(repo, branch)
        .or_else(|| status.remote.clone())
        .ok_or("No remote is configured")?;
    if let Some(upstream) = &status.upstream
        && status.remote.as_deref() == Some(remote.as_str())
        && merge_ref(repo, branch).as_deref() != Some(format!("refs/heads/{branch}").as_str())
    {
        return Err(format!(
            "{branch} tracks {upstream}, which has another name, so Push won't update it. \
             Push from a terminal to choose the remote branch."
        ));
    }
    Ok(PushPlan {
        remote,
        set_upstream: status.upstream.is_none(),
    })
}

/// Fetch from the remote, pull from the upstream, or push the branch
/// (see [`push_plan`]), then report the new status. Pull fast-forwards or rebases unpublished local
/// commits after safety checks. Push is never forced. Pushing a branch without an upstream
/// publishes it and sets the upstream.
///
/// # Errors
/// Fails without a remote, branch, or upstream the action needs, while a
/// merge or rebase is in progress (pull), when a rebase is unsafe
/// (pull) or the remote has newer commits (push), when Push would update a
/// branch of another name, when the remote rejects the credentials, and on
/// other Git errors.
pub fn sync(repo: &Path, action: SyncAction) -> Result<SyncStatus> {
    let status = sync_status(repo)?;
    match action {
        SyncAction::Fetch => {
            let remote = status
                .remote
                .as_deref()
                .context("No remote is configured")?;
            fetch(repo, remote)?;
            if let Some(push) = separate_push_remote(repo, &status) {
                fetch(repo, &push)?;
            }
        }
        SyncAction::Pull => {
            let branch = status
                .branch
                .as_deref()
                .context("Check out a branch before pulling")?;
            let upstream = status.upstream.as_deref().with_context(|| {
                match &status.missing_upstream {
                    Some(missing) => {
                        format!("{branch} tracks {missing}, which no longer exists")
                    }
                    None => match local_upstream(repo, branch) {
                        Some(local) => format!(
                            "{branch} tracks the local branch {local}; pull only follows a remote"
                        ),
                        None => format!("{branch} has no upstream to pull from"),
                    },
                }
            })?;
            ensure_no_operation(repo)?;
            fetch(repo, status.remote.as_deref().unwrap_or("origin"))?;
            // A fast-forward needs only the upstream. A rebase also needs
            // current push refs to avoid rewriting published commits.
            let push_fetch = separate_push_remote(repo, &status)
                .map(|push| fetch(repo, &push))
                .transpose();
            let (ahead, behind) = counts(repo, "@{upstream}")?;
            if ahead > 0 && behind > 0 {
                push_fetch.map_err(|e| {
                    anyhow!("Cannot verify the push target: {e}. Please merge or rebase by hand.")
                })?;
                rebase_onto_upstream(repo, branch, upstream, &status)?;
            } else {
                network(
                    repo,
                    &["merge", "--ff-only", "--no-edit", "@{upstream}"],
                    HOOK_TIMEOUT,
                )?;
            }
        }
        SyncAction::Push => {
            let plan = push_plan(repo, &status).map_err(|reason| anyhow!(reason))?;
            let branch = status.branch.as_deref().unwrap_or_default();
            let refspec = format!("HEAD:refs/heads/{branch}");
            let mut args = vec!["push"];
            if plan.set_upstream {
                args.push("--set-upstream");
            }
            args.extend(["--", plan.remote.as_str(), refspec.as_str()]);
            network(repo, &args, HOOK_TIMEOUT).map_err(|e| push_error(e, &plan.remote))?;
        }
    }
    sync_status(repo)
}

fn tracked_status(repo: &Path) -> Result<String> {
    run(git(repo).args([
        "status",
        "--porcelain",
        "--untracked-files=no",
        "--ignore-submodules=dirty",
    ]))
}

fn rebase_onto_upstream(
    repo: &Path,
    branch: &str,
    upstream: &str,
    status: &SyncStatus,
) -> Result<()> {
    let dirty = tracked_status(repo)?;
    if !dirty.is_empty() {
        bail!(
            "Commit or discard your changes to tracked files before pulling. {branch} has diverged from {upstream}."
        );
    }
    let up = run(git(repo).args(["rev-parse", "--verify", "@{upstream}^{commit}"]))?;
    let head = run(git(repo).args(["rev-parse", "HEAD"]))?;
    let reason = format!("{branch} has diverged from {upstream} and could not be rebased");
    check_rebase(repo, branch, status, &up)
        .map_err(|e| anyhow!("{reason}: {e}. Please merge or rebase by hand."))?;
    let result = network(
        repo,
        &[
            "-c",
            "rebase.autoStash=false",
            "-c",
            "rebase.updateRefs=false",
            "-c",
            "rebase.autoSquash=false",
            "-c",
            "rebase.backend=merge",
            "rebase",
            "--quiet",
            "--rebase-merges=no-rebase-cousins",
            "--empty=drop",
            "--no-fork-point",
            &up,
        ],
        HOOK_TIMEOUT,
    );
    let Err(error) = result else { return Ok(()) };
    let conflicts =
        names(repo, &["diff", "--name-only", "--diff-filter=U", "-z"]).unwrap_or_default();
    let detail = if conflicts.is_empty() {
        error
            .to_string()
            .lines()
            .filter(|l| !l.starts_with("hint:"))
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        format!("conflicts in {}", conflicts.join(", "))
    };
    if ensure_no_operation(repo).is_err()
        && let Err(abort) = network(repo, &["rebase", "--abort"], HOOK_TIMEOUT)
    {
        bail!(
            "{reason}: {detail}. git rebase --abort failed: {abort}. Check the repository before you merge or rebase by hand."
        );
    }
    if run(git(repo).args(["rev-parse", "HEAD"])).ok() != Some(head)
        || run(git(repo).args(["symbolic-ref", "HEAD"])).ok()
            != Some(format!("refs/heads/{branch}"))
        || tracked_status(repo).ok() != Some(dirty)
        || ensure_no_operation(repo).is_err()
    {
        bail!(
            "{reason}: {detail}. Could not verify restoration. Check git status and git rebase --abort before you merge or rebase by hand."
        );
    }
    bail!("{reason}: {detail}. Nothing was changed. Please merge or rebase by hand.")
}

fn check_rebase(repo: &Path, branch: &str, status: &SyncStatus, up: &str) -> Result<()> {
    if let Some(remote) = push_remote(repo, branch).or_else(|| status.remote.clone()) {
        let target = format!("refs/remotes/{remote}/{branch}");
        let published = run(git(repo).args(["for-each-ref", "--format=%(refname)", &target]))?;
        if published.lines().any(|r| r == target) {
            let exclude = format!("^{up}");
            if run(git(repo).args(["rev-list", "--count", "HEAD", &exclude]))?
                != run(git(repo).args([
                    "rev-list",
                    "--count",
                    "HEAD",
                    &exclude,
                    &format!("^{target}"),
                ]))?
            {
                bail!("local commits are already published on {remote}/{branch}");
            }
        }
    }
    let range = format!("{up}..HEAD");
    // Recreating a merge loses manual edits, even if Git reports no conflicts.
    for line in run(git(repo).args([
        "log",
        "--no-show-signature",
        "--merges",
        "--format=%H %T %P",
        &range,
    ]))?
    .lines()
    {
        let parts: Vec<_> = line.split_whitespace().collect();
        let [id, tree, left, right] = parts.as_slice() else {
            bail!("cannot safely recreate a multi-parent merge")
        };
        if run(git(repo).args(["merge-tree", "--write-tree", "--no-messages", left, right]))
            .ok()
            .as_deref()
            != Some(*tree)
        {
            bail!(
                "cannot safely recreate merge {id} (requires Git 2.38 or newer and no manual merge edits)"
            );
        }
    }
    check_obstructions(repo, up, &range)
}

// Unlike run(), preserve leading whitespace in the first filename.
fn names(repo: &Path, args: &[&str]) -> Result<Vec<String>> {
    let out = git(repo).args(args).output()?;
    if !out.status.success() {
        bail!("{}", String::from_utf8_lossy(&out.stderr))
    }
    Ok(std::str::from_utf8(&out.stdout)?
        .split_terminator('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect())
}

fn check_obstructions(repo: &Path, up: &str, range: &str) -> Result<()> {
    // Git can silently overwrite ignored files, even during intermediate checkouts.
    let tracked: std::collections::HashSet<_> =
        names(repo, &["ls-tree", "-r", "-z", "--name-only", "HEAD"])?
            .into_iter()
            .collect();
    let mut paths = names(
        repo,
        &[
            "log",
            "-m",
            "--format=",
            "--name-only",
            "--no-renames",
            "--diff-filter=A",
            "-z",
            range,
        ],
    )?;
    let boundary = run(git(repo).args(["rev-list", "--boundary", range]))?;
    for tree in std::iter::once(up).chain(boundary.lines().filter_map(|s| s.strip_prefix('-'))) {
        paths.extend(names(
            repo,
            &[
                "diff",
                "--name-only",
                "--no-renames",
                "--diff-filter=D",
                "-z",
                tree,
                "HEAD",
            ],
        )?);
    }
    for name in paths {
        if tracked.contains(&name) {
            continue;
        }
        let path = Path::new(&name);
        for part in path.ancestors().filter(|p| !p.as_os_str().is_empty()) {
            match repo.join(part).symlink_metadata() {
                Ok(meta) if part == path || !meta.is_dir() => {
                    bail!("an untracked or ignored path blocks checkout of {name}")
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            }
        }
    }
    Ok(())
}

/// Fetches without `--prune`, so the user's `fetch.prune` setting decides.
fn fetch(repo: &Path, remote: &str) -> Result<()> {
    network(repo, &["fetch", "--", remote], FETCH_TIMEOUT)?;
    Ok(())
}

/// The push remote, when it differs from the remote fetch uses.
fn separate_push_remote(repo: &Path, status: &SyncStatus) -> Option<String> {
    push_plan(repo, status)
        .ok()
        .map(|plan| plan.remote)
        .filter(|remote| status.remote.as_deref() != Some(remote.as_str()))
}

/// Whether HEAD points at a commit; a new repository's branch has none until its first commit.
fn has_commits(repo: &Path) -> bool {
    run(git(repo).args(["rev-parse", "--verify", "-q", "HEAD"])).is_ok()
}

/// The local branch a branch tracks (`branch.<name>.remote = .`), such as `main`.
fn local_upstream(repo: &Path, branch: &str) -> Option<String> {
    let remote =
        run(git(repo).args(["config", "--get", &format!("branch.{branch}.remote")])).ok()?;
    if remote != "." {
        return None;
    }
    let merge = merge_ref(repo, branch)?;
    Some(
        merge
            .strip_prefix("refs/heads/")
            .unwrap_or(&merge)
            .to_string(),
    )
}

/// The remote a branch tracks, when it tracks a remote rather than a local branch.
fn tracked_remote(repo: &Path, branch: &str) -> Option<String> {
    run(git(repo).args(["config", "--get", &format!("branch.{branch}.remote")]))
        .ok()
        .filter(|r| !r.is_empty() && r != "." && !r.starts_with('-'))
}

/// The remote branch a branch merges from, such as `refs/heads/main`.
fn merge_ref(repo: &Path, branch: &str) -> Option<String> {
    run(git(repo).args(["config", "--get", &format!("branch.{branch}.merge")]))
        .ok()
        .filter(|m| !m.is_empty())
}

/// The remote Git pushes a branch to when it differs from the one it fetches from.
fn push_remote(repo: &Path, branch: &str) -> Option<String> {
    [
        format!("branch.{branch}.pushRemote"),
        "remote.pushDefault".into(),
    ]
    .iter()
    .find_map(|key| run(git(repo).args(["config", "--get", key])).ok())
    .filter(|r| !r.is_empty() && r != "." && !r.starts_with('-'))
}

fn default_remote(repo: &Path) -> Option<String> {
    let out = run(git(repo).arg("remote")).ok()?;
    let remotes: Vec<_> = out.lines().filter(|r| !r.starts_with('-')).collect();
    if remotes.contains(&"origin") {
        return Some("origin".into());
    }
    match remotes.as_slice() {
        [only] => Some((*only).to_string()),
        _ => None,
    }
}

/// Commits HEAD has that `other` lacks, and the reverse.
fn counts(repo: &Path, other: &str) -> Result<(u32, u32)> {
    let out = run(git(repo).args([
        "rev-list",
        "--left-right",
        "--count",
        &format!("HEAD...{other}"),
    ]))?;
    let mut parts = out.split_whitespace().map(|n| n.parse().unwrap_or(0));
    Ok((parts.next().unwrap_or(0), parts.next().unwrap_or(0)))
}

/// Git writes `FETCH_HEAD` per worktree, so a linked worktree has its own.
fn last_fetch(repo: &Path) -> Option<u64> {
    let path = run(git(repo).args(["rev-parse", "--git-path", "FETCH_HEAD"])).ok()?;
    let modified = repo
        .join(printed_path(&path))
        .metadata()
        .ok()?
        .modified()
        .ok()?;
    u64::try_from(modified.duration_since(UNIX_EPOCH).ok()?.as_millis()).ok()
}

/// Run a Git command that may talk to a remote. It cannot prompt for
/// credentials, and it is stopped, with the hooks and helpers it started,
/// after `timeout`.
fn network(repo: &Path, args: &[&str], timeout: Duration) -> Result<String> {
    let mut cmd = git(repo);
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never");
    let custom_ssh = std::env::var_os("GIT_SSH_COMMAND").is_some()
        || std::env::var_os("GIT_SSH").is_some()
        || run(git(repo).args(["config", "--get", "core.sshCommand"])).is_ok();
    if !custom_ssh {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    let (success, stdout, stderr) = bounded(cmd, None, timeout)?;
    if !success {
        bail!(network_error(stderr.trim()));
    }
    Ok(stdout.trim().to_string())
}

pub(crate) fn bounded(
    mut cmd: std::process::Command,
    input: Option<Vec<u8>>,
    timeout: Duration,
) -> Result<(bool, String, String)> {
    cmd.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        // Its own process group, so a timeout also stops hooks and helpers.
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().context("running git")?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());
    if let (Some(mut pipe), Some(bytes)) = (child.stdin.take(), input) {
        thread::spawn(move || {
            let _ = pipe.write_all(&bytes);
        });
    }
    let success = wait(&mut child, timeout)?;
    let deadline = Instant::now() + DRAIN_GRACE;
    let stdout = stdout.collect(deadline);
    let stderr = stderr.collect(deadline);
    Ok((success, stdout, stderr))
}

/// A pipe read on another thread, keeping what has arrived so far.
struct Drain {
    text: Arc<Mutex<Vec<u8>>>,
    done: mpsc::Receiver<()>,
}

impl Drain {
    /// Everything read by the time the pipe closes or `deadline` passes. A
    /// helper Git started may keep the pipe open, so this never waits for
    /// the end past the deadline, and keeps the output that came before.
    fn collect(self, deadline: Instant) -> String {
        let _ = self
            .done
            .recv_timeout(deadline.saturating_duration_since(Instant::now()));
        let bytes = self.text.lock().map(|t| t.clone()).unwrap_or_default();
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

fn drain(pipe: Option<impl Read + Send + 'static>) -> Drain {
    let text = Arc::new(Mutex::new(Vec::new()));
    let (send, done) = mpsc::channel();
    let shared = Arc::clone(&text);
    thread::spawn(move || {
        if let Some(mut pipe) = pipe {
            let mut chunk = [0u8; 8192];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Ok(mut text) = shared.lock() {
                            text.extend_from_slice(&chunk[..n]);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
        }
        let _ = send.send(());
    });
    Drain { text, done }
}

fn wait(child: &mut Child, timeout: Duration) -> Result<bool> {
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status.success());
        }
        if start.elapsed() > timeout {
            stop_group(child);
            let _ = child.wait();
            bail!(
                "Git did not finish within {} seconds. Check the network connection, \
                 or a Git hook that runs long (a pre-push test run, for one).",
                timeout.as_secs()
            );
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// Stop Git and everything in its process group.
fn stop_group(child: &mut Child) {
    #[cfg(unix)]
    {
        let _ = crate::process::background_command("kill")
            .args(["-TERM", "--", &format!("-{}", child.id())])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && matches!(child.try_wait(), Ok(None)) {
            thread::sleep(Duration::from_millis(50));
        }
        let _ = crate::process::background_command("kill")
            .args(["-KILL", "--", &format!("-{}", child.id())])
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

fn network_error(stderr: &str) -> String {
    const AUTH: [&str; 6] = [
        "could not read Username",
        "could not read Password",
        "terminal prompts disabled",
        "Authentication failed",
        "Permission denied (publickey",
        "Host key verification failed",
    ];
    if AUTH.iter().any(|m| stderr.contains(m)) {
        return "The remote rejected the credentials, or Git needed to ask for them. \
                For GitHub over HTTPS run `gh auth setup-git`; for SSH, add your key to ssh-agent."
            .into();
    }
    if stderr.is_empty() {
        "git failed".into()
    } else {
        stderr.into()
    }
}

fn push_error(e: anyhow::Error, remote: &str) -> anyhow::Error {
    let message = e.to_string();
    if message.contains("[rejected]")
        || message.contains("non-fast-forward")
        || message.contains("fetch first")
    {
        anyhow::anyhow!("{remote} has commits this branch does not; pull first")
    } else {
        e
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::{env, fs, process};

    struct Fixture(PathBuf);

    impl Fixture {
        /// A bare `origin` with one commit on `main`, and a clone of it at `a`.
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = env::temp_dir().join(format!(
                "patchbay-remote-{}-{}",
                process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let fixture = Self(dir.canonicalize().unwrap());
            fixture.git(".", &["init", "-q", "--bare", "-b", "main", "origin.git"]);
            fixture.git(".", &["clone", "-q", "origin.git", "a"]);
            fixture.git("a", &["symbolic-ref", "HEAD", "refs/heads/main"]);
            fixture.configure("a");
            fixture.commit("a", "init");
            fixture.git("a", &["push", "-q", "-u", "origin", "main"]);
            fixture
        }

        fn path(&self, rel: &str) -> PathBuf {
            self.0.join(rel)
        }

        fn git(&self, rel: &str, args: &[&str]) -> String {
            let out = Command::new("git")
                .arg("-C")
                .arg(self.path(rel))
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "init.defaultBranch=main",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }

        fn commit(&self, rel: &str, name: &str) {
            fs::write(self.path(rel).join(name), name).unwrap();
            self.git(rel, &["add", "."]);
            self.git(rel, &["commit", "-qm", name]);
        }

        fn configure(&self, rel: &str) {
            for (key, value) in [
                ("user.name", "t"),
                ("user.email", "t@t"),
                ("commit.gpgsign", "false"),
            ] {
                self.git(rel, &["config", key, value]);
            }
        }

        fn group(&self) -> crate::git::RepoGroup {
            crate::git::RepoGroup {
                root: self.path("a"),
                members: vec![("root".into(), String::new())],
            }
        }

        fn clone_b(&self) {
            self.git(".", &["clone", "-q", "origin.git", "b"]);
            self.configure("b");
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    use crate::commit::commit;
    use crate::git::uncommitted;

    #[test]
    fn commit_only_selected_files_preserves_partial_and_staged_changes() {
        let f = Fixture::new();
        for name in ["old", "delete", "partial", "a.txt"] {
            f.commit("a", name);
        }
        fs::write(f.path("a/partial"), "stage").unwrap();
        fs::write(f.path("a/staged"), "stage").unwrap();
        f.git("a", &["add", "."]);
        fs::write(f.path("a/partial"), "working").unwrap();
        fs::write(f.path("a/a.txt"), "working").unwrap();
        fs::write(f.path("a/extra"), "extra").unwrap();
        let before = f.git("a", &["status", "--porcelain"]);
        f.git("a", &["mv", "old", "renamed"]);
        fs::remove_file(f.path("a/delete")).unwrap();
        fs::write(f.path("a/init"), "modified").unwrap();
        fs::write(f.path("a/[a].txt"), "new").unwrap();
        let group = f.group();
        let mut files = uncommitted(&group).unwrap();
        files.retain(|file| {
            matches!(
                file.path.as_str(),
                "renamed" | "delete" | "init" | "[a].txt"
            )
        });
        assert_eq!(files.len(), 4);
        commit(&group, &files, "selected").unwrap();
        assert_eq!(before, f.git("a", &["status", "--porcelain"]));
        assert_eq!(f.git("a", &["show", ":partial"]), "stage");
        assert_eq!(f.git("a", &["show", "HEAD:[a].txt"]), "new");
        assert_eq!(f.git("a", &["show", "HEAD:renamed"]), "old");
    }

    #[test]
    fn first_commit_and_missing_identity() {
        let f = Fixture::new();
        f.git("a", &["switch", "--orphan", "new"]);
        fs::write(f.path("a/first"), "first").unwrap();
        let group = f.group();
        let files = uncommitted(&group).unwrap();
        f.git("a", &["config", "user.useConfigOnly", "true"]);
        f.git("a", &["config", "user.name", ""]);
        let error = commit(&group, &files, "first").unwrap_err().to_string();
        assert!(error.contains("ident") || error.contains("name"), "{error}");
        f.configure("a");
        commit(&group, &files, "first").unwrap();
        assert_eq!(f.git("a", &["rev-list", "--count", "HEAD"]), "1");
    }

    #[cfg(unix)]
    #[test]
    fn rejecting_hook_preserves_status_and_reports_its_message() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.git("a", &["config", "core.hooksPath", ".git/hooks"]);
        let hook = f.path("a/.git/hooks/pre-commit");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(
            &hook,
            "#!/bin/sh\necho 'Authentication failed in hook' >&2\nexit 1\n",
        )
        .unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(f.path("a/new"), "new").unwrap();
        let group = f.group();
        let before = f.git("a", &["status", "--porcelain"]);
        let error = commit(&group, &uncommitted(&group).unwrap(), "test")
            .unwrap_err()
            .to_string();
        assert!(error.contains("Authentication failed in hook"), "{error}");
        assert_eq!(before, f.git("a", &["status", "--porcelain"]));
    }

    #[test]
    fn rename_cannot_include_an_unselected_recreated_source() {
        let f = Fixture::new();
        f.git("a", &["mv", "init", "moved"]);
        fs::write(f.path("a/init"), "other").unwrap();
        let group = f.group();
        let mut files = uncommitted(&group).unwrap();
        files.retain(|f| f.path == "moved");
        assert!(
            commit(&group, &files, "rename")
                .unwrap_err()
                .to_string()
                .contains("overlaps")
        );
    }

    #[test]
    fn rename_refuses_ignored_file_recreated_at_old_path() {
        let f = Fixture::new();
        fs::write(f.path("a/.env"), "old").unwrap();
        f.git("a", &["add", ".env"]);
        f.git("a", &["commit", "-q", "-m", "env"]);
        let head = f.git("a", &["rev-parse", "HEAD"]);
        f.git("a", &["mv", ".env", ".env.example"]);
        fs::write(f.path("a/.git/info/exclude"), ".env\n").unwrap();
        fs::write(f.path("a/.env"), "secret").unwrap();
        let group = f.group();
        let files = uncommitted(&group).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].old_path.as_deref(), Some(".env"));
        let error = commit(&group, &files, "rename").unwrap_err().to_string();
        assert!(
            error.contains(".env") && error.contains("still exists"),
            "{error}"
        );
        assert_eq!(f.git("a", &["rev-parse", "HEAD"]), head);
        assert_eq!(f.git("a", &["show", "HEAD:.env"]), "old");
        assert_eq!(fs::read_to_string(f.path("a/.env")).unwrap(), "secret");

        // On case-insensitive filesystems, a case-variant ignored file at the
        // old path would also be re-added by Git unless refused.
        f.git("a", &["reset", "-q", "--hard", "HEAD"]);
        fs::write(f.path("a/Foo.txt"), "old").unwrap();
        f.git("a", &["add", "Foo.txt"]);
        f.git("a", &["commit", "-q", "-m", "foo"]);
        let head = f.git("a", &["rev-parse", "HEAD"]);
        f.git("a", &["mv", "Foo.txt", "bar.txt"]);
        fs::write(f.path("a/.git/info/exclude"), ".env\nfoo.txt\n").unwrap();
        fs::write(f.path("a/foo.txt"), "secret").unwrap();
        let files = uncommitted(&group).unwrap();
        if f.path("a/Foo.txt").symlink_metadata().is_ok() {
            let error = commit(&group, &files, "rename").unwrap_err().to_string();
            assert!(
                error.contains("Foo.txt") && error.contains("still exists"),
                "{error}"
            );
            assert_eq!(f.git("a", &["rev-parse", "HEAD"]), head);
            assert_eq!(f.git("a", &["show", "HEAD:Foo.txt"]), "old");
        } else {
            commit(&group, &files, "rename").unwrap();
            assert_eq!(f.git("a", &["show", "HEAD:bar.txt"]), "old");
            assert!(run(git(&group.root).args(["cat-file", "-e", "HEAD:Foo.txt"])).is_err());
        }
        assert_eq!(fs::read_to_string(f.path("a/foo.txt")).unwrap(), "secret");

        // A case-only rename must not be misreported as `old_path` still existing.
        f.git("a", &["reset", "-q", "--hard", "HEAD"]);
        f.git("a", &["mv", "Foo.txt", "foo2.txt"]);
        f.git("a", &["commit", "-q", "-m", "rename back"]);
        f.git("a", &["mv", "foo2.txt", "Foo2.txt"]);
        let files = uncommitted(&group).unwrap();
        if let Err(error) = commit(&group, &files, "case rename") {
            let message = error.to_string();
            assert!(!message.contains("still exists"), "{message}");
        } else {
            assert_eq!(f.git("a", &["show", "HEAD:Foo2.txt"]), "old");
        }
    }

    #[test]
    fn stale_and_index_only_deletions_are_refused() {
        let f = Fixture::new();
        let group = f.group();
        fs::write(f.path("a/init"), "edit").unwrap();
        let stale = uncommitted(&group).unwrap();
        f.git("a", &["restore", "init"]);
        f.git("a", &["rm", "--cached", "init"]);
        assert!(
            commit(&group, &stale, "test")
                .unwrap_err()
                .to_string()
                .contains("changed")
        );
        assert!(
            commit(&group, &uncommitted(&group).unwrap(), "test")
                .unwrap_err()
                .to_string()
                .contains("still exists")
        );
    }

    #[test]
    fn conflicts_are_refused_even_without_merge_head() {
        let f = Fixture::new();
        f.git("a", &["switch", "-c", "side"]);
        fs::write(f.path("a/init"), "side").unwrap();
        f.git("a", &["commit", "-am", "side"]);
        f.git("a", &["switch", "main"]);
        fs::write(f.path("a/init"), "main").unwrap();
        f.git("a", &["commit", "-am", "main"]);
        let group = f.group();
        assert!(run(git(&group.root).args(["merge", "side"])).is_err());
        fs::write(f.path("a/new"), "new").unwrap();
        let mut files = uncommitted(&group).unwrap();
        files.retain(|file| file.path == "new");
        assert!(
            commit(&group, &files, "test")
                .unwrap_err()
                .to_string()
                .contains("merge")
        );
        f.git("a", &["merge", "--quit"]);
        assert!(
            commit(&group, &uncommitted(&group).unwrap(), "test")
                .unwrap_err()
                .to_string()
                .contains("unresolved conflicts")
        );
    }

    #[test]
    fn status_counts_commits_ahead_of_upstream() {
        let f = Fixture::new();
        let status = sync_status(&f.path("a")).unwrap();
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!(status.upstream.as_deref(), Some("origin/main"));
        assert_eq!(status.remote.as_deref(), Some("origin"));
        assert_eq!((status.ahead, status.behind), (0, 0));
        f.commit("a", "two");
        assert_eq!(sync_status(&f.path("a")).unwrap().ahead, 1);
    }

    #[test]
    fn push_sends_commits_and_fetch_sees_them_from_another_clone() {
        let f = Fixture::new();
        f.clone_b();
        f.commit("a", "two");
        let unpushed = sync_status(&f.path("a")).unwrap();
        assert_eq!(unpushed.push_to.as_deref(), Some("origin/main"));
        assert_eq!(unpushed.unpushed, Some(1));
        let pushed = sync(&f.path("a"), SyncAction::Push).unwrap();
        assert_eq!((pushed.ahead, pushed.behind), (0, 0));
        assert_eq!(sync_status(&f.path("b")).unwrap().behind, 0);
        let fetched = sync(&f.path("b"), SyncAction::Fetch).unwrap();
        assert_eq!((fetched.ahead, fetched.behind), (0, 1));
        assert!(fetched.last_fetch_ms.is_some());
        let pulled = sync(&f.path("b"), SyncAction::Pull).unwrap();
        assert_eq!((pulled.ahead, pulled.behind), (0, 0));
        assert!(f.path("b/two").exists());
    }

    #[test]
    fn pull_rebases_only_the_current_branch_and_pushes_normally() {
        let f = diverged();
        f.git("b", &["config", "rebase.updateRefs", "true"]);
        f.git("b", &["branch", "saved"]);
        let old = f.git("b", &["rev-parse", "HEAD"]);
        sync(&f.path("b"), SyncAction::Fetch).unwrap();
        assert_eq!(old, f.git("b", &["rev-parse", "HEAD"]));
        let status = sync(&f.path("b"), SyncAction::Pull).unwrap();
        assert_eq!((status.ahead, status.behind), (1, 0));
        assert_eq!(old, f.git("b", &["rev-parse", "saved"]));
        sync(&f.path("b"), SyncAction::Push).unwrap();
    }

    fn diverged() -> Fixture {
        let f = Fixture::new();
        f.clone_b();
        f.commit("a", "two");
        sync(&f.path("a"), SyncAction::Push).unwrap();
        f.commit("b", "other");
        f
    }

    #[test]
    fn pull_preserves_clean_merges_but_refuses_manual_merge_edits() {
        for edited in [false, true] {
            let f = diverged();
            f.git("b", &["switch", "-c", "side", "HEAD~"]);
            f.commit("b", "side");
            f.git("b", &["switch", "main"]);
            f.git("b", &["merge", "--no-edit", "side"]);
            if edited {
                fs::write(f.path("b/init"), "manual").unwrap();
                f.git("b", &["commit", "-a", "--amend", "--no-edit"]);
            }
            let before = f.git("b", &["rev-parse", "HEAD"]);
            let result = sync(&f.path("b"), SyncAction::Pull);
            if edited {
                assert!(result.unwrap_err().to_string().contains("recreate merge"));
                assert_eq!(before, f.git("b", &["rev-parse", "HEAD"]));
            } else {
                assert_eq!(result.unwrap().ahead, 3);
                assert_eq!(
                    f.git("b", &["rev-list", "--count", "--merges", "HEAD"]),
                    "1"
                );
            }
        }
    }

    #[test]
    fn pull_aborts_conflicts_and_restores_checkout() {
        let f = diverged();
        fs::write(f.path("b/two"), "different").unwrap();
        f.git("b", &["add", "two"]);
        f.git("b", &["commit", "-m", "collision"]);
        fs::write(f.path("b/mine"), "untouched").unwrap();
        let head = f.git("b", &["rev-parse", "HEAD"]);
        let error = sync(&f.path("b"), SyncAction::Pull)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("two") && error.contains("by hand"),
            "{error}"
        );
        assert_eq!(head, f.git("b", &["rev-parse", "HEAD"]));
        assert_eq!(f.git("b", &["branch", "--show-current"]), "main");
        assert_eq!(f.git("b", &["status", "--porcelain"]), "?? mine");
        assert_eq!(fs::read_to_string(f.path("b/mine")).unwrap(), "untouched");
        assert_eq!(fs::read_to_string(f.path("b/two")).unwrap(), "different");
        ensure_no_operation(&f.path("b")).unwrap();
    }

    #[test]
    fn pull_refuses_tracked_edits_without_stashing() {
        let f = diverged();
        f.git("b", &["config", "rebase.autoStash", "true"]);
        fs::write(f.path("b/init"), "edits").unwrap();
        for staged in [false, true] {
            if staged {
                f.git("b", &["add", "init"]);
            }
            let error = sync(&f.path("b"), SyncAction::Pull)
                .unwrap_err()
                .to_string();
            assert!(error.contains("tracked files"), "{error}");
            assert_eq!(f.git("b", &["stash", "list"]), "");
        }
    }

    #[test]
    fn pull_protects_ignored_files() {
        let f = diverged();
        fs::write(f.path("b/.git/info/exclude"), "two\n").unwrap();
        fs::write(f.path("b/two"), "mine").unwrap();
        let error = sync(&f.path("b"), SyncAction::Pull)
            .unwrap_err()
            .to_string();
        assert!(error.contains("ignored"), "{error}");
        assert_eq!(fs::read_to_string(f.path("b/two")).unwrap(), "mine");
    }

    #[test]
    fn pull_protects_commits_published_on_a_fork() {
        let f = diverged();
        f.git(".", &["init", "--bare", "fork.git"]);
        f.git("b", &["remote", "add", "fork", "../fork.git"]);
        f.git("b", &["config", "remote.pushDefault", "fork"]);
        f.git("b", &["push", "fork", "main"]);
        let error = sync(&f.path("b"), SyncAction::Pull)
            .unwrap_err()
            .to_string();
        assert!(error.contains("published"), "{error}");
    }

    #[test]
    fn push_is_rejected_when_the_remote_has_new_commits() {
        let f = Fixture::new();
        f.clone_b();
        f.commit("a", "two");
        sync(&f.path("a"), SyncAction::Push).unwrap();
        f.commit("b", "other");
        let error = sync(&f.path("b"), SyncAction::Push)
            .unwrap_err()
            .to_string();
        assert!(error.contains("pull first"), "{error}");
    }

    #[test]
    fn pushing_a_new_branch_publishes_it_and_sets_its_upstream() {
        let f = Fixture::new();
        f.git("a", &["switch", "-q", "-c", "feature/x"]);
        let before = sync_status(&f.path("a")).unwrap();
        assert_eq!(before.upstream, None);
        assert_eq!(before.remote.as_deref(), Some("origin"));
        let error = sync(&f.path("a"), SyncAction::Pull)
            .unwrap_err()
            .to_string();
        assert!(error.contains("no upstream"), "{error}");
        let after = sync(&f.path("a"), SyncAction::Push).unwrap();
        assert_eq!(after.upstream.as_deref(), Some("origin/feature/x"));
        assert_eq!(
            f.git("origin.git", &["rev-parse", "feature/x"]),
            f.git("a", &["rev-parse", "HEAD"])
        );
    }

    #[test]
    fn push_never_moves_a_remote_branch_of_another_name() {
        let f = Fixture::new();
        f.git(
            "a",
            &["switch", "-q", "-c", "feat", "--track", "origin/main"],
        );
        f.commit("a", "feature");
        let status = sync_status(&f.path("a")).unwrap();
        assert_eq!(status.upstream.as_deref(), Some("origin/main"));
        assert!(status.push_refused.unwrap().contains("another name"));
        assert_eq!(status.push_to, None);
        let error = sync(&f.path("a"), SyncAction::Push)
            .unwrap_err()
            .to_string();
        assert!(error.contains("another name"), "{error}");
        assert_eq!(f.git("origin.git", &["rev-list", "--count", "main"]), "1");
    }

    #[test]
    fn push_follows_the_configured_push_remote() {
        let f = Fixture::new();
        f.git(".", &["init", "-q", "--bare", "-b", "main", "fork.git"]);
        let fork = f.path("fork.git");
        f.git("a", &["remote", "add", "fork", fork.to_str().unwrap()]);
        f.git("a", &["config", "remote.pushDefault", "fork"]);
        f.commit("a", "two");
        let before = sync_status(&f.path("a")).unwrap();
        assert_eq!(before.push_to.as_deref(), Some("fork/main"));
        assert_eq!(before.unpushed, None);
        let after = sync(&f.path("a"), SyncAction::Push).unwrap();
        assert_eq!((after.unpushed, after.push_behind), (Some(0), 0));
        assert_eq!(after.ahead, 1, "the upstream stays origin/main");
        assert_eq!(
            f.git("fork.git", &["rev-parse", "main"]),
            f.git("a", &["rev-parse", "HEAD"])
        );
        assert_eq!(f.git("origin.git", &["rev-list", "--count", "main"]), "1");
    }

    #[test]
    fn a_pruned_upstream_is_reported_and_never_republished_elsewhere() {
        let f = Fixture::new();
        f.git("a", &["switch", "-q", "-c", "gone"]);
        sync(&f.path("a"), SyncAction::Push).unwrap();
        f.git("origin.git", &["branch", "-D", "gone"]);
        // Fetch prunes only when the user's config asks it to.
        f.git("a", &["config", "fetch.prune", "true"]);
        sync(&f.path("a"), SyncAction::Fetch).unwrap();
        let status = sync_status(&f.path("a")).unwrap();
        assert_eq!(status.upstream, None);
        assert_eq!(status.missing_upstream.as_deref(), Some("origin/gone"));
        assert_eq!(status.remote.as_deref(), Some("origin"));
        let error = sync(&f.path("a"), SyncAction::Push)
            .unwrap_err()
            .to_string();
        assert!(error.contains("no longer exists"), "{error}");
    }

    #[test]
    fn a_linked_worktree_reports_its_own_fetch_time() {
        let f = Fixture::new();
        f.git("a", &["worktree", "add", "-q", "-b", "wt", "../wt"]);
        assert_eq!(sync_status(&f.path("wt")).unwrap().last_fetch_ms, None);
        sync(&f.path("wt"), SyncAction::Fetch).unwrap();
        assert!(sync_status(&f.path("wt")).unwrap().last_fetch_ms.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_helper_holding_the_output_open_does_not_stall_a_push() {
        use std::os::unix::fs::PermissionsExt as _;
        let f = Fixture::new();
        // Like an SSH connection master: it outlives Git, holding its output pipes.
        let hooks = f
            .path("a")
            .join(f.git("a", &["rev-parse", "--git-path", "hooks"]));
        fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-push");
        fs::write(&hook, "#!/bin/sh\nsleep 30 &\nexit 0\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        f.commit("a", "two");
        let start = Instant::now();
        sync(&f.path("a"), SyncAction::Push).unwrap();
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn a_helper_holding_the_output_open_keeps_the_rejection_message() {
        use std::os::unix::fs::PermissionsExt as _;
        let f = Fixture::new();
        f.clone_b();
        f.commit("a", "two");
        sync(&f.path("a"), SyncAction::Push).unwrap();
        f.commit("b", "other");
        let hooks = f
            .path("b")
            .join(f.git("b", &["rev-parse", "--git-path", "hooks"]));
        fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-push");
        fs::write(&hook, "#!/bin/sh\nsleep 30 &\nexit 0\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let start = Instant::now();
        let error = sync(&f.path("b"), SyncAction::Push)
            .unwrap_err()
            .to_string();
        assert!(start.elapsed() < Duration::from_secs(10));
        assert!(error.contains("pull first"), "{error}");
    }

    #[test]
    fn an_unborn_branch_reports_status_and_refuses_push() {
        let f = Fixture::new();
        f.git(".", &["init", "-q", "-b", "main", "fresh"]);
        let origin = f.path("origin.git");
        f.git(
            "fresh",
            &["remote", "add", "origin", origin.to_str().unwrap()],
        );
        f.git("fresh", &["fetch", "-q", "origin"]);
        f.git("fresh", &["config", "branch.main.remote", "origin"]);
        f.git("fresh", &["config", "branch.main.merge", "refs/heads/main"]);
        let status = sync_status(&f.path("fresh")).unwrap();
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!((status.ahead, status.behind), (0, 0));
        assert!(status.push_refused.unwrap().contains("no commits"));
        sync(&f.path("fresh"), SyncAction::Fetch).unwrap();
    }

    #[test]
    fn a_branch_tracking_a_local_branch_keeps_its_upstream() {
        let f = Fixture::new();
        f.git("a", &["switch", "-q", "-c", "feat", "--track", "main"]);
        f.commit("a", "feature");
        let status = sync_status(&f.path("a")).unwrap();
        assert!(status.push_refused.unwrap().contains("local branch main"));
        let error = sync(&f.path("a"), SyncAction::Push)
            .unwrap_err()
            .to_string();
        assert!(error.contains("local branch"), "{error}");
        assert_eq!(f.git("a", &["config", "branch.feat.remote"]), ".");
        let error = sync(&f.path("a"), SyncAction::Pull)
            .unwrap_err()
            .to_string();
        assert!(error.contains("local branch"), "{error}");
    }

    #[test]
    fn fetch_also_refreshes_a_separate_push_remote() {
        let f = Fixture::new();
        f.git(".", &["init", "-q", "--bare", "-b", "main", "fork.git"]);
        let fork = f.path("fork.git");
        f.git("a", &["remote", "add", "fork", fork.to_str().unwrap()]);
        f.git("a", &["config", "remote.pushDefault", "fork"]);
        sync(&f.path("a"), SyncAction::Push).unwrap();
        // Another machine updates the fork.
        f.git(".", &["clone", "-q", fork.to_str().unwrap(), "elsewhere"]);
        f.commit("elsewhere", "remote");
        f.git("elsewhere", &["push", "-q", "origin", "main"]);
        assert_eq!(sync_status(&f.path("a")).unwrap().push_behind, 0);
        let fetched = sync(&f.path("a"), SyncAction::Fetch).unwrap();
        assert_eq!(fetched.push_behind, 1);
    }

    #[test]
    fn detached_head_and_missing_remote_are_refused() {
        let f = Fixture::new();
        f.git("a", &["switch", "-q", "--detach"]);
        let status = sync_status(&f.path("a")).unwrap();
        assert_eq!(status.branch, None);
        assert!(sync(&f.path("a"), SyncAction::Push).is_err());
        f.git("a", &["switch", "-q", "main"]);
        f.git("a", &["remote", "remove", "origin"]);
        let error = sync(&f.path("a"), SyncAction::Fetch)
            .unwrap_err()
            .to_string();
        assert!(error.contains("No remote"), "{error}");
    }

    #[test]
    fn pull_waits_for_an_active_merge_to_finish() {
        let f = Fixture::new();
        f.commit("a", "two");
        let head = f.git("a", &["rev-parse", "HEAD"]);
        let marker = f.git("a", &["rev-parse", "--git-path", "MERGE_HEAD"]);
        fs::write(f.path("a").join(marker), head).unwrap();
        let error = sync(&f.path("a"), SyncAction::Pull)
            .unwrap_err()
            .to_string();
        assert!(error.contains("active Git operation"), "{error}");
    }

    #[test]
    fn credential_failures_explain_how_to_sign_in() {
        let message = network_error(
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
        );
        assert!(message.contains("gh auth setup-git"));
        assert_eq!(network_error("fatal: boom"), "fatal: boom");
    }
}
