//! Exercise the packaged reporter as a separate process, including its inherited environment.
#![allow(clippy::disallowed_methods)]
use patchbay_core::adapters::Adapter;
use patchbay_core::agent_hooks::{
    GENERATION_ENV, HookEvent, JOURNAL_ENV, PROVIDER_ENV, SECRET_GUARD_ENV, SESSION_ENV,
};
use patchbay_core::pty::{PtyManager, SessionSpec};
use patchbay_core::status::AgentState;
use patchbay_core::{EventSink, TerminalEvent};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "patchbay-reporter-{}-{}-{:?}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run(provider: &str, payload: &str, env: &[(String, String)]) -> std::process::Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_patchbay-sessiond"));
    command
        .args(["report-status", provider])
        .env_clear()
        .envs(env.iter().cloned());
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(payload.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}
fn assert_silent(output: &std::process::Output) {
    assert!(output.status.success());
    assert!(output.stdout.is_empty());
    assert!(output.stderr.is_empty());
}
#[test]
fn reporter_is_silent_inert_outside_patchbay_and_orders_all_reports() {
    let fixture = Fixture::new();
    let payload = r#"{"hook_event_name":"UserPromptSubmit","session_id":"12345678-conversation","turn_id":"12345678-turn","prompt":"hello"}"#;
    assert_silent(&run("codex", payload, &[]));
    assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 0);
    let env = vec![
        (SESSION_ENV.into(), "origin-session".into()),
        (GENERATION_ENV.into(), "42".into()),
        (PROVIDER_ENV.into(), "codex".into()),
        (JOURNAL_ENV.into(), fixture.0.display().to_string()),
    ];
    assert_silent(&run("claude", payload, &env)); // A different provider cannot report this session.
    assert_silent(&run("codex", "malformed", &env));
    let subagent = payload.replace("\"prompt\":", "\"agent_id\":\"child\",\"prompt\":");
    assert_silent(&run("codex", &subagent, &env));
    assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 0);
    for event in [
        "UserPromptSubmit",
        "PermissionRequest",
        "PostToolUse",
        "Stop",
        "Interrupt",
        "SessionEnd",
    ] {
        assert_silent(&run(
            "codex",
            &payload.replace("UserPromptSubmit", event),
            &env,
        ));
    }
    for sequence in 1..=6 {
        let event: HookEvent = serde_json::from_slice(
            &std::fs::read(fixture.0.join(format!("{sequence:020}.json"))).unwrap(),
        )
        .unwrap();
        assert_eq!(event.session, "origin-session");
        assert_eq!(event.generation, 42);
        assert_eq!(event.sequence, sequence);
        assert_eq!(event.provider, Adapter::Codex);
    }
    let mut claude_env = env.clone();
    claude_env[2].1 = "claude".into();
    let payload = payload.replace("turn_id", "prompt_id");
    assert_silent(&run("claude", &payload, &claude_env));
    let event: HookEvent = serde_json::from_slice(
        &std::fs::read(fixture.0.join("00000000000000000007.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(event.provider, Adapter::Claude);
}

#[test]
fn antigravity_reporter_gives_turns_and_delivers_the_briefing() {
    let fixture = Fixture::new();
    let journal = fixture.0.join("journal");
    std::fs::create_dir(&journal).unwrap();
    let briefing = fixture.0.join("briefing.md");
    std::fs::write(&briefing, "Work only on lib.").unwrap();
    let env = vec![
        (SESSION_ENV.into(), "agy-session".into()),
        (GENERATION_ENV.into(), "3".into()),
        (PROVIDER_ENV.into(), "antigravity".into()),
        (JOURNAL_ENV.into(), journal.display().to_string()),
        (
            "PATCHBAY_CONTEXT_FILE".into(),
            briefing.display().to_string(),
        ),
    ];
    let payload = |event: &str, extra: &str| {
        format!(
            r#"{{"hookEventName":"{event}","conversationId":"cb59d959-b037-42ed-9422-d8cb874b1262","lastUserInput":"hello"{extra}}}"#
        )
    };
    // Codex's session can't take Antigravity's reports, or the reverse.
    let mut codex = env.clone();
    codex[2].1 = "codex".into();
    assert_silent(&run(
        "antigravity",
        &payload("PreInvocation", r#","invocationNum":0"#),
        &codex,
    ));
    assert_silent(&run(
        "codex",
        &payload("PreInvocation", r#","invocationNum":0"#),
        &env,
    ));
    assert_eq!(std::fs::read_dir(&journal).unwrap().count(), 0);

    let start = run("antigravity", &payload("SessionStart", ""), &env);
    assert!(start.status.success());
    let injected: serde_json::Value = serde_json::from_slice(&start.stdout).unwrap();
    assert_eq!(
        injected["injectSteps"][0]["systemMessage"]["systemMessage"],
        "Work only on lib."
    );
    assert_silent(&run(
        "antigravity",
        &payload("PreInvocation", r#","invocationNum":0"#),
        &env,
    ));
    // Later model calls in the turn report nothing.
    assert_silent(&run(
        "antigravity",
        &payload("PreInvocation", r#","invocationNum":1"#),
        &env,
    ));
    assert_silent(&run(
        "antigravity",
        &payload("Stop", r#","fullyIdle":true"#),
        &env,
    ));
    let read = |sequence: u64| -> HookEvent {
        serde_json::from_slice(
            &std::fs::read(journal.join(format!("{sequence:020}.json"))).unwrap(),
        )
        .unwrap()
    };
    let (start, prompt, stop) = (read(1), read(2), read(3));
    assert_eq!(start.event, "SessionStart");
    assert_eq!(prompt.event, "UserPromptSubmit");
    assert_eq!(prompt.prompt.as_deref(), Some("hello"));
    assert_eq!(prompt.provider, Adapter::Antigravity);
    assert_eq!(stop.event, "Stop");
    assert!(prompt.turn.is_some());
    assert_eq!(stop.turn, prompt.turn);
    assert!(!journal.join("00000000000000000004.json").exists());
}

#[derive(Default)]
struct Sink(Mutex<Vec<TerminalEvent>>);
impl EventSink for Sink {
    fn emit(&self, event: TerminalEvent) {
        self.0.lock().unwrap().push(event);
    }
}
fn wait_for(manager: &PtyManager, state: AgentState) {
    // Approval detection includes a quiet window and a journal polling interval;
    // allow scheduling headroom when the suite runs in parallel.
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if manager.snapshot("origin-session").is_some_and(|s| {
            s.status
                .agent
                .as_ref()
                .is_some_and(|a| a.state == state && a.authoritative)
        }) {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("status did not reach {state:?}");
}
#[cfg(unix)]
#[test]
fn pty_journal_delivers_native_reports_and_rejects_spoofed_launch_transport() {
    let fixture = Fixture::new();
    let manager = Arc::new(PtyManager::default());
    let sink = Arc::new(Sink::default());
    // The fixture shell prints its native reporting directory into a file for the test harness.
    let directory_file = fixture.0.join("directory");
    let quote = |p: &Path| format!("'{}'", p.display().to_string().replace('\'', "'\\''"));
    manager
        .spawn(
            SessionSpec {
                stop_command: String::new(),
                purpose: patchbay_core::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "origin-session".into(),
                cwd: fixture.0.clone(),
                command: format!(
                    "printf '%s' \"$PATCHBAY_REPORT_DIR\" > {}; sleep 60",
                    quote(&directory_file)
                ),
                env: BTreeMap::from([
                    (PROVIDER_ENV.into(), "codex".into()),
                    (GENERATION_ENV.into(), "999".into()),
                    (SESSION_ENV.into(), "wrong-session".into()),
                    (JOURNAL_ENV.into(), "/tmp/wrong-directory".into()),
                ]),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: Vec::new(),
            },
            sink.clone(),
        )
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !directory_file.is_file() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let dir = std::fs::read_to_string(directory_file).unwrap();
    assert_ne!(dir, "/tmp/wrong-directory");
    let generation = manager.snapshot("origin-session").unwrap().generation;
    let env = vec![
        (SESSION_ENV.into(), "origin-session".into()),
        (GENERATION_ENV.into(), generation.to_string()),
        (PROVIDER_ENV.into(), "codex".into()),
        (JOURNAL_ENV.into(), dir),
    ];
    let payload = r#"{"hook_event_name":"UserPromptSubmit","session_id":"12345678-conversation","turn_id":"12345678-turn","prompt":"hello"}"#;
    assert_silent(&run("codex", payload, &env));
    wait_for(&manager, AgentState::Working);
    assert_silent(&run(
        "codex",
        &payload.replace("UserPromptSubmit", "PermissionRequest"),
        &env,
    ));
    wait_for(&manager, AgentState::NeedsInput);
    assert_silent(&run(
        "codex",
        &payload.replace("UserPromptSubmit", "Stop"),
        &env,
    ));
    wait_for(&manager, AgentState::Review);
    // Exit while a second turn's approval is pending, without a progress or
    // SessionEnd hook. Finalization must not leave a deferred NeedsInput behind.
    let next = payload.replace("12345678-turn", "12345678-next-turn");
    assert_silent(&run("codex", &next, &env));
    wait_for(&manager, AgentState::Working);
    assert_silent(&run(
        "codex",
        &next.replace("UserPromptSubmit", "PermissionRequest"),
        &env,
    ));
    manager.stop("origin-session");
    let deadline = Instant::now() + Duration::from_secs(5);
    while manager.snapshot("origin-session").unwrap().running && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let ended = manager.snapshot("origin-session").unwrap();
    assert!(!ended.running);
    assert_eq!(ended.status.agent.unwrap().state, AgentState::Ended);
    if let Some(TerminalEvent::Status { status, .. }) = manager.mark_seen("origin-session") {
        assert_eq!(status.agent.unwrap().state, AgentState::Ended);
    }
    let events = sink.0.lock().unwrap();
    let exit = events
        .iter()
        .position(|e| matches!(e, TerminalEvent::Exited { .. }))
        .unwrap();
    assert!(
        !events[exit..]
            .iter()
            .any(|e| matches!(e, TerminalEvent::Status { .. }))
    );
}

#[test]
fn concurrent_reporters_commit_unique_ordered_events_under_contention() {
    let fixture = Fixture::new();
    let env = vec![
        (SESSION_ENV.into(), "origin-session".into()),
        (GENERATION_ENV.into(), "42".into()),
        (PROVIDER_ENV.into(), "codex".into()),
        (JOURNAL_ENV.into(), fixture.0.display().to_string()),
    ];
    let threads: Vec<_> = (0..16).map(|index| {
        let env = env.clone();
        std::thread::spawn(move || {
            let payload = format!(r#"{{"hook_event_name":"UserPromptSubmit","session_id":"12345678-conversation","turn_id":"12345678-turn-{index}","prompt":"prompt-{index}"}}"#);
            assert_silent(&run("codex", &payload, &env));
        })
    }).collect();
    for thread in threads {
        thread.join().unwrap();
    }
    let mut prompts = std::collections::HashSet::new();
    for sequence in 1..=16 {
        let event: HookEvent = serde_json::from_slice(
            &std::fs::read(fixture.0.join(format!("{sequence:020}.json"))).unwrap(),
        )
        .unwrap();
        assert_eq!(event.sequence, sequence);
        prompts.insert(event.prompt.unwrap());
    }
    assert_eq!(prompts.len(), 16);
}

#[cfg(unix)]
#[test]
fn muse_scrubbed_env_reporter_resolves_pty_ancestor_and_guards_subagents() {
    let fixture = Fixture::new();
    let launches = fixture.0.join("muse-launches");
    let manager = Arc::new(PtyManager::new().with_muse_launches_dir(launches.clone()));
    let sink = Arc::new(Sink::default());
    let quote = |p: &Path| format!("'{}'", p.display().to_string().replace('\'', "'\\''"));
    let reporter = PathBuf::from(env!("CARGO_BIN_EXE_patchbay-sessiond"));
    let guard_out = fixture.0.join("guard.json");
    let done_file = fixture.0.join("done");
    let script = fixture.0.join("run-hooks.sh");
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    let path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into());
    let root_id = "00000000-0000-4000-8000-000000000001";
    let turn_id = "00000000-0000-4000-8000-000000000002";
    let child_id = "00000000-0000-4000-8000-000000000003";
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
set -e
run_hook() {{
  printf '%s' "$1" | env -i HOME={home} PATH={path} {reporter} report-status muse {launches}
}}
run_hook '{{"hook_event_name":"SessionStart","source":"startup","session_id":"{root_id}"}}'
run_hook '{{"hook_event_name":"UserPromptSubmit","prompt":"Reply with PATCHBAY_VALIDATION","session_id":"{root_id}","turn_id":"{turn_id}"}}'
run_hook '{{"hook_event_name":"PreToolUse","session_id":"{root_id}","turn_id":"{turn_id}","tool_name":"read_file","tool_input":{{"Path":"/workspace/README.md"}}}}'
run_hook '{{"hook_event_name":"PreToolUse","session_id":"{child_id}","child_session_id":"{child_id}","subagent_id":"observer","turn_id":"{child_id}","tool_name":"read_file","tool_input":{{"Path":"/workspace/.env"}}}}' > {guard_out}
run_hook '{{"hook_event_name":"Stop","stop_hook_active":false,"last_assistant_message":"echo: Reply with PATCHBAY_VALIDATION","session_id":"{root_id}","turn_id":"{turn_id}"}}'
: > {done_file}
sleep 60
"#,
            home = quote(Path::new(&home)),
            path = quote(Path::new(&path)),
            reporter = quote(&reporter),
            launches = quote(&launches),
            guard_out = quote(&guard_out),
            done_file = quote(&done_file),
        ),
    )
    .unwrap();
    manager
        .spawn(
            SessionSpec {
                stop_command: String::new(),
                purpose: patchbay_core::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "origin-session".into(),
                cwd: fixture.0.clone(),
                command: format!("/bin/sh {}", quote(&script)),
                env: BTreeMap::from([
                    (PROVIDER_ENV.into(), "muse".into()),
                    (SECRET_GUARD_ENV.into(), "1".into()),
                ]),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: Vec::new(),
            },
            sink,
        )
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    while !done_file.is_file() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(done_file.is_file(), "hook script did not finish");
    wait_for(&manager, AgentState::Review);

    let snap = manager.snapshot("origin-session").unwrap();
    let agent = snap.status.agent.as_ref().unwrap();
    assert_eq!(agent.provider, Some(Adapter::Muse));
    assert_eq!(agent.conversation_id.as_deref(), Some(root_id));
    assert_eq!(
        snap.replies.last().map(|r| r.text.as_str()),
        Some("echo: Reply with PATCHBAY_VALIDATION")
    );
    assert!(
        snap.activity
            .iter()
            .any(|a| a.tool == "Read" && a.target.as_deref() == Some("/workspace/README.md")),
        "expected Read activity, got {:?}",
        snap.activity
    );
    assert!(
        !snap
            .activity
            .iter()
            .any(|a| a.target.as_deref() == Some("/workspace/.env")),
        "subagent activity should not be journaled"
    );
    let guard_reply: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&guard_out).unwrap()).unwrap();
    assert_eq!(
        guard_reply["hookSpecificOutput"]["permissionDecision"],
        "deny"
    );

    // Stopping the PTY removes its launch record from muse-launches.
    manager.stop("origin-session");
    let deadline = Instant::now() + Duration::from_secs(5);
    while manager.snapshot("origin-session").unwrap().running && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let remaining: Vec<_> = std::fs::read_dir(&launches)
        .unwrap()
        .flatten()
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("json"))
        .collect();
    assert!(
        remaining.is_empty(),
        "expected launch record cleanup on exit, found {remaining:?}"
    );
}

#[cfg(unix)]
#[test]
fn secret_guarded_muse_launch_fails_closed_when_registry_cannot_be_prepared() {
    let fixture = Fixture::new();
    // Point muse_launches_dir at a regular file so private_dir/begin_spawn fails.
    let blocked = fixture.0.join("not-a-dir");
    std::fs::write(&blocked, b"blocker").unwrap();
    let manager = Arc::new(PtyManager::new().with_muse_launches_dir(blocked));
    let sink = Arc::new(Sink::default());
    let result = manager.spawn(
        SessionSpec {
            stop_command: String::new(),
            purpose: patchbay_core::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: "guarded-muse".into(),
            cwd: fixture.0.clone(),
            command: "/bin/sh -c 'sleep 1'".into(),
            env: BTreeMap::from([
                (PROVIDER_ENV.into(), "muse".into()),
                (SECRET_GUARD_ENV.into(), "1".into()),
            ]),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: Vec::new(),
        },
        sink,
    );
    assert!(
        result.is_err(),
        "expected guarded Muse launch to fail closed when launch registry is unavailable"
    );
}

/// A fake `opencode` that reports as Patchbay's plugin does, from the launch environment alone.
#[cfg(unix)]
#[test]
fn opencode_local_model_reports_working_waiting_and_finished() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let script = fixture.0.join("opencode");
    std::fs::write(
        &script,
        r#"#!/bin/sh
report() { printf '{"session_id":"ses_d8f924059ffeCT2FBUD37Rk92z","turn_id":"msg_2706dbfad001qHdbouTBa6Z6wR",%s}' "$1" | "$PATCHBAY_OPENCODE_REPORTER" report-status opencode; }
next() { while [ ! -e "$1" ]; do sleep 0.02; done; }
printf '%s' "$OPENCODE_CONFIG_CONTENT" > config.json
report '"hook_event_name":"SessionStart","source":"startup"'
report '"hook_event_name":"UserPromptSubmit","prompt":"Build it"'
next ask
report '"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"make"}'
next answer
report '"hook_event_name":"PermissionDecided"'
next finish
report '"hook_event_name":"Stop","last_assistant_message":"Built."'
stty raw; : > raw
dd bs=8 count=2 of=keys 2>/dev/null; : > interrupted
sleep 60
"#,
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    let manager = Arc::new(
        PtyManager::new()
            .with_opencode_reporter(
                &fixture.0.join("reporters"),
                PathBuf::from(env!("CARGO_BIN_EXE_patchbay-sessiond")),
            )
            .unwrap(),
    );
    manager
        .spawn(
            SessionSpec {
                stop_command: String::new(),
                purpose: patchbay_core::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "origin-session".into(),
                cwd: fixture.0.clone(),
                command: format!(
                    "PATCHBAY_LOCAL_MODEL=lan PATCHBAY_OPENCODE_URL=http://localhost:1/v1 '{}' --model pb-lan/m",
                    script.display()
                ),
                env: BTreeMap::new(),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: Vec::new(),
            },
            Arc::new(Sink::default()),
        )
        .unwrap();
    let signal = |name: &str| std::fs::write(fixture.0.join(name), "").unwrap();
    wait_for(&manager, AgentState::Working);
    signal("ask");
    wait_for(&manager, AgentState::NeedsInput);
    signal("answer");
    wait_for(&manager, AgentState::Working);
    signal("finish");
    wait_for(&manager, AgentState::Review);
    let snapshot = manager.snapshot("origin-session").unwrap();
    let agent = snapshot.status.agent.unwrap();
    assert_eq!(agent.provider, Some(Adapter::OpenCode));
    assert_eq!(agent.prompt.as_deref(), Some("Build it"));
    assert_eq!(
        agent.conversation_id.as_deref(),
        Some("ses_d8f924059ffeCT2FBUD37Rk92z")
    );
    assert_eq!(snapshot.replies.last().unwrap().text, "Built.");
    let config: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fixture.0.join("config.json")).unwrap()).unwrap();
    let plugin = config["plugin"][0].as_str().unwrap();
    assert!(Path::new(plugin.strip_prefix("file://").unwrap()).is_file());
    // OpenCode needs two Escs and reads two in one write as another key, so `dd` must see each.
    let exists = |name: &str| {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !fixture.0.join(name).exists() {
            assert!(Instant::now() < deadline, "{name} never appeared");
            std::thread::sleep(Duration::from_millis(10));
        }
    };
    exists("raw");
    manager
        .interrupt_generation("origin-session", snapshot.generation)
        .unwrap();
    exists("interrupted");
    assert_eq!(std::fs::read(fixture.0.join("keys")).unwrap(), b"\x1b\x1b");
    manager.stop("origin-session");
}
