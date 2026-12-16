//! Start the container runtime a stack needs before its terminals run: a `docker compose
//! up` against a stopped Colima or Docker Desktop otherwise fails with "Cannot connect to
//! the Docker daemon", which reads like a bug in the stack. It never refuses a start:
//! when it can't bring Docker up it says so and the stack runs anyway, since its own
//! commands may know better (a Linux daemon, Podman, a remote context, `colima start`).
use std::ffi::OsString;
use std::io::Read;
use std::process::Stdio;
use std::time::{Duration, Instant};

/// How long starting the runtime and waiting for Docker to answer may take.
pub const START_TIMEOUT: Duration = Duration::from_secs(120);
/// How long one `docker info` may take: a wedged daemon can hang it.
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
/// How long output may keep arriving after the command exits.
const OUTPUT_GRACE: Duration = Duration::from_secs(2);

/// Whether `command` runs Docker (`docker …`, `docker-compose …`).
#[must_use]
pub fn uses_docker(command: &str) -> bool {
    command
        .split(|c: char| c.is_whitespace() || ";&|()`'\"".contains(c))
        .map(|word| word.rsplit('/').next().unwrap_or(word))
        .any(|word| word == "docker" || word == "docker-compose")
}

/// The shell the checks run in, so `docker` and `colima` resolve as in the user's
/// terminals ([`crate::pty`] runs them through the interactive login shell too).
pub struct Shell {
    program: OsString,
    flag: &'static str,
    path: Option<OsString>,
}

impl Shell {
    /// The user's login shell, as terminals run.
    #[must_use]
    pub fn login() -> Self {
        Self {
            program: std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into()),
            flag: "-ilc",
            path: None,
        }
    }

    /// `/bin/sh -c` with exactly `path` as `PATH`, for tests.
    #[cfg(test)]
    fn plain(path: OsString) -> Self {
        Self {
            program: "/bin/sh".into(),
            flag: "-c",
            path: Some(path),
        }
    }

    /// Run `script`; its success and output, or `None` if it didn't finish by `timeout`.
    fn run(&self, script: &str, timeout: Duration) -> Option<(bool, String)> {
        let mut command = crate::process::background_command(&self.program);
        command
            .args([self.flag, script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(path) = &self.path {
            command.env("PATH", path);
        }
        let mut child = command.spawn().ok()?;
        // Read while it runs: a full pipe (a first `colima start`'s download progress) would
        // otherwise block it until the timeout.
        let output = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let readers: Vec<_> = [
            child
                .stdout
                .take()
                .map(|o| Box::new(o) as Box<dyn Read + Send>),
            child
                .stderr
                .take()
                .map(|e| Box::new(e) as Box<dyn Read + Send>),
        ]
        .into_iter()
        .flatten()
        .map(|mut pipe| {
            let output = output.clone();
            std::thread::spawn(move || {
                let mut chunk = [0; 8192];
                while let Ok(n) = pipe.read(&mut chunk) {
                    if n == 0 {
                        break;
                    }
                    output.lock().unwrap().extend_from_slice(&chunk[..n]);
                }
            })
        })
        .collect();
        let deadline = Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
            }
        };
        // A daemon it started (Colima's) can hold the pipes open: keep what arrives soon
        // after it exits, as Git commands do.
        let drain = Instant::now() + OUTPUT_GRACE;
        while !readers.iter().all(std::thread::JoinHandle::is_finished) && Instant::now() < drain {
            std::thread::sleep(Duration::from_millis(20));
        }
        let output = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
        Some((status.success(), output))
    }

    fn docker_answers(&self) -> bool {
        self.run("docker info >/dev/null 2>&1", PROBE_TIMEOUT)
            .is_some_and(|(ok, _)| ok)
    }
}

/// How to start the runtime behind a Docker context, and its name for people.
fn starter(context: &str) -> Option<(String, &'static str)> {
    if context == "colima" {
        return Some(("colima start".into(), "Colima"));
    }
    if let Some(profile) = context.strip_prefix("colima-")
        && !profile.is_empty()
        && profile
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    {
        return Some((format!("colima start --profile {profile}"), "Colima"));
    }
    if context == "desktop-linux" {
        return Some(("open -a Docker".into(), "Docker Desktop"));
    }
    None
}

/// Make sure Docker answers before a stack that uses it starts: when `docker info`
/// fails, start the runtime `docker context show` points to (Colima or Docker Desktop)
/// and wait up to `wait` for Docker to answer. Returns what it started, or why it
/// couldn't, for the action's report; `None` when Docker was already up. The start goes
/// ahead either way.
#[must_use]
pub fn ensure(shell: &Shell, wait: Duration) -> Option<String> {
    if shell.docker_answers() {
        return None;
    }
    let context = shell
        .run("docker context show", PROBE_TIMEOUT)
        .filter(|(ok, _)| *ok)
        .map(|(_, out)| out.trim().to_string())
        .unwrap_or_default();
    let Some((command, name)) = starter(&context) else {
        return Some(if context.is_empty() {
            "Docker didn't answer, and `docker context show` didn't say which runtime to start: started the stack anyway.".into()
        } else {
            format!(
                "Docker didn't answer, and Patchbay doesn't know how to start the `{context}` Docker context: started the stack anyway."
            )
        });
    };
    let deadline = Instant::now() + wait;
    match shell.run(&command, wait) {
        Some((true, _)) => {}
        Some((false, output)) => {
            let last = output
                .lines()
                .map(str::trim)
                .rfind(|l| !l.is_empty())
                .unwrap_or("no output");
            return Some(format!(
                "Docker didn't answer and `{command}` failed to start {name} ({last}): started the stack anyway."
            ));
        }
        None => {
            return Some(format!(
                "Docker didn't answer and {name} didn't start within {} s (`{command}`): started the stack anyway.",
                wait.as_secs()
            ));
        }
    }
    loop {
        if shell.docker_answers() {
            return Some(format!(
                "Started {name} first, since Docker wasn't running."
            ));
        }
        if Instant::now() >= deadline {
            return Some(format!(
                "Started {name}, but Docker didn't answer within {} s: started the stack anyway.",
                wait.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

    /// A folder with a fake `docker` (up once `up` exists, in context `context`) and a
    /// fake `colima` that brings it up, ahead of the system's tools.
    struct Fake(PathBuf);
    impl Fake {
        fn new(context: &str) -> Self {
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "patchbay-runtime-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let up = dir.join("up");
            let script = |name: &str, body: String| {
                let file = dir.join(name);
                std::fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            };
            script(
                "docker",
                format!(
                    "case \"$1\" in info) test -f '{}' ;; context) echo '{context}' ;; esac",
                    up.display()
                ),
            );
            script(
                "colima",
                format!("echo \"$@\" > '{0}.args'; touch '{0}'", up.display()),
            );
            Self(dir)
        }
        fn shell(&self) -> Shell {
            Shell::plain(format!("{}:/usr/bin:/bin", self.0.display()).into())
        }
        fn up(&self) -> bool {
            Path::new(&self.0.join("up")).exists()
        }
    }
    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn docker_commands_are_recognised() {
        assert!(uses_docker("docker compose up -d --wait && echo READY"));
        assert!(uses_docker("cd api && /usr/local/bin/docker-compose up"));
        assert!(!uses_docker("npm run dev"));
        assert!(!uses_docker("./scripts/dockerize.sh"));
    }

    #[test]
    fn a_stopped_colima_is_started_before_the_stack() {
        let fake = Fake::new("colima");
        let started = ensure(&fake.shell(), Duration::from_secs(10));
        assert!(fake.up());
        assert!(started.unwrap().contains("Started Colima"));
        // Already up: nothing to do.
        assert_eq!(ensure(&fake.shell(), Duration::from_secs(10)), None);
    }

    #[test]
    fn a_colima_profile_starts_that_profile() {
        let fake = Fake::new("colima-work");
        let _ = ensure(&fake.shell(), Duration::from_secs(10));
        let args = std::fs::read_to_string(fake.0.join("up.args")).unwrap();
        assert_eq!(args.trim(), "start --profile work");
    }

    #[test]
    fn an_unknown_context_warns_and_lets_the_start_go_ahead() {
        let fake = Fake::new("remote-box");
        let warning = ensure(&fake.shell(), Duration::from_secs(10)).unwrap();
        assert!(warning.contains("`remote-box`"), "{warning}");
        assert!(warning.contains("anyway"), "{warning}");
        assert!(!fake.up());
    }

    #[test]
    fn output_past_a_pipe_buffer_does_not_hang_the_command() {
        let shell = Shell::plain("/usr/bin:/bin".into());
        let (ok, output) = shell
            .run(
                "i=0; while [ $i -lt 3000 ]; do echo 'downloading 0123456789 0123456789 0123456789'; echo progress >&2; i=$((i+1)); done",
                Duration::from_secs(10),
            )
            .expect("finishes before the timeout");
        assert!(ok);
        assert!(output.len() > 128 * 1024, "{}", output.len());
    }

    #[test]
    fn a_daemon_holding_the_pipes_does_not_hang_the_command() {
        let shell = Shell::plain("/usr/bin:/bin".into());
        let started = Instant::now();
        let (ok, output) = shell
            .run("echo started; sleep 30 &", Duration::from_secs(10))
            .expect("finishes before the timeout");
        assert!(ok);
        assert!(output.contains("started"));
        assert!(started.elapsed() < Duration::from_secs(8));
    }
}
